import { describe, expect, it, vi } from 'vitest'
import { PiSessionObserver } from './pi-session-observer'
import { backgroundWorkByRun } from '../../shared/background-work'

function setup() {
  const observer = new PiSessionObserver()
  const onWake = vi.fn()
  const bind = (runId: string) => observer.bind({ sessionId: 'session', runId, onWake })
  bind('launch')
  return { observer, bind, onWake }
}

function start(observer: PiSessionObserver, id = 'job2', isError = false) {
  const call = { toolCallId: 'call-' + id, toolName: 'job_start' }
  observer.observe({ ...call, type: 'tool_execution_start', args: { command: 'npm run build --token SECRET' } })
  observer.observe({ ...call, type: 'tool_execution_end', isError, result: { details: { id, log: '/private/SECRET' } } })
}

function notice(headline: string, error = false) {
  return { type: 'message_end', message: {
    role: 'custom', customType: 'background-job', details: { headline, error, last: 'SECRET' }
  } }
}

describe('Pi background commands', () => {
  it('tracks a launch past settle, chat and a subagent snapshot without a second prompt', () => {
    const { observer, bind, onWake } = setup()
    start(observer)
    observer.observe({ type: 'agent_settled' })
    expect(observer.backgroundPinIds()).toEqual(['job:call-job2'])
    expect(observer.sessionWork()).toMatchObject({ phase: 'waiting', tasks: [{
      taskId: 'job2', originRunId: 'launch', state: 'running', tool: 'Bash', kind: 'command',
      toolUseId: 'call-job2', canInspect: false, canStop: false
    }] })
    bind('chat')
    observer.observe({ type: 'agent_start' })
    observer.tasks.applySnapshot({ generatedAt: 12, runs: [], omittedRuns: 0 }, Date.now(), { complete: true })
    observer.tasks.clearWidget(Date.now())
    observer.observe({ type: 'agent_settled' })
    expect(observer.tasks.pending).toBe(true)
    observer.observe(notice('job2 exited 0 · 12s'))
    expect(observer.backgroundPinIds()).toEqual([])
    const work = observer.sessionWork()
    expect(work.phase).toBe('inactive')
    expect(backgroundWorkByRun(work)).toMatchObject([{ runId: 'launch', work: {
      tasks: [{ state: 'complete', exitCode: 0, elapsed: '12s' }]
    } }])
    expect(JSON.stringify([work, observer.tasks.wire('session')])).not.toContain('SECRET')
    expect(onWake).not.toHaveBeenCalled()
    observer.dispose()
  })

  it('keeps parallel jobs distinct and ignores output matches, user text and duplicate events', () => {
    const { observer, onWake } = setup()
    start(observer)
    start(observer, 'job3')
    observer.observe({ type: 'agent_settled' })
    observer.observe(notice('job3 matched /exited 0/'))
    observer.observe({ type: 'message_end', message: { role: 'assistant', content: 'job3 exited 0 · 3s' } })
    observer.observe(notice('job2 exited 17 · 1m2s', true))
    observer.observe(notice('job2 exited 0 · 1s'))
    start(observer)
    expect(observer.sessionWork().tasks).toMatchObject([
      { taskId: 'job2', state: 'failed', exitCode: 17 }, { taskId: 'job3', state: 'running' }
    ])
    observer.observe(notice('job3 killed · 1h2m', true))
    expect(observer.sessionWork().tasks[1].state).toBe('stopped')
    expect(onWake).not.toHaveBeenCalled()
    expect(observer.backgroundPinIds()).toEqual([])
    observer.dispose()
  })

  it('keeps a job independent from a subagent with the same id and their delivery rules', () => {
    const { observer, onWake } = setup()
    start(observer)
    observer.tasks.applyTaskEvent({ type: 'started', runId: 'job2', at: Date.now() })
    observer.observe({ type: 'agent_settled' })
    observer.observe(notice('job2 failed · 1s', true))
    expect(observer.tasks.task('job2', 'job:call-job2')?.state).toBe('failed')
    expect(observer.tasks.task('job2', 'job2')?.state).toBe('running')
    expect(observer.backgroundPinIds()).toEqual(['job2'])
    expect(onWake).not.toHaveBeenCalled()
    observer.dispose()
  })

  it('requires a valid receipt and does not guess success on transport loss', () => {
    const { observer } = setup()
    start(observer, 'job1', true)
    start(observer, 'not-a-job')
    observer.observe(notice('job2 failed · 2s', true))
    expect(observer.sessionWork().tasks).toEqual([])
    start(observer)
    observer.observe(notice('job2 still running'))
    observer.dispose()
    expect(observer.backgroundPinIds()).toEqual([])
    expect(observer.sessionWork()).toMatchObject({ phase: 'inactive', taskStop: 'unavailable' })
    expect(observer.sessionWork().tasks).toMatchObject([{ taskId: 'job2', state: 'lost', canStop: false }])
    expect(observer.sessionWork().tasks[0]?.status).toBeUndefined()
  })

  it('tracks bash auto-background jobs and structured terminal states', () => {
    const { observer } = setup()
    const call = { toolCallId: 'call-auto', toolName: 'bash' }
    observer.observe({ ...call, type: 'tool_execution_start', args: { command: 'sleep 30 --token SECRET' } })
    observer.observe({ ...call, type: 'tool_execution_end', result: { details: { job: { id: 'job7', state: 'running' } } } })
    observer.observe({ type: 'agent_settled' })
    expect(observer.sessionWork()).toMatchObject({ phase: 'waiting', tasks: [{
      taskId: 'job7', state: 'running', kind: 'command', description: 'job7 · sleep', toolUseId: 'call-auto'
    }] })
    expect(observer.backgroundPinIds()).toEqual(['job:call-auto'])
    const verdict = observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { last: 'SECRET', job: { id: 'job7', state: 'exited', exitCode: 0, elapsed: '12s' } }
    } })
    expect(verdict).toBe('private')
    expect(observer.sessionWork().tasks).toMatchObject([{
      taskId: 'job7', state: 'complete', exitCode: 0, elapsed: '12s', description: 'job7 · sleep'
    }])
    expect(observer.backgroundPinIds()).toEqual([])
    expect(JSON.stringify([observer.sessionWork(), observer.tasks.wire('session')])).not.toContain('SECRET')
    observer.dispose()
  })

  it('maps structured failed, nonzero exited and killed jobs and ignores malformed receipts', () => {
    const { observer } = setup()
    const launch = (call: string, job: Record<string, unknown>, toolName = 'bash') => {
      observer.observe({ type: 'tool_execution_start', toolCallId: call, toolName, args: { command: 'make test' } })
      observer.observe({ type: 'tool_execution_end', toolCallId: call, toolName, result: { details: { job } } })
    }
    launch('c1', { id: 'job3', state: 'failed' })
    launch('c2', { id: 'job4', state: 'exited', exitCode: 17 })
    launch('c3', { id: 'job5', state: 'killed' })
    launch('bad1', { id: '../secret', state: 'running' })
    launch('bad2', { id: 'job6', state: 'bogus' })
    launch('bad3', { id: 'job9', state: 'running' }, 'read')
    expect(observer.sessionWork().tasks).toMatchObject([
      { taskId: 'job3', state: 'failed' },
      { taskId: 'job4', state: 'failed', exitCode: 17 },
      { taskId: 'job5', state: 'stopped' }
    ])
    expect(observer.sessionWork().tasks).toHaveLength(3)
    observer.dispose()
  })

  it('separates launches that reuse a process-local job id and resolves only the exact receipt', () => {
    const { observer } = setup()
    const launch = (call: string) => {
      observer.observe({ type: 'tool_execution_start', toolCallId: call, toolName: 'bash', args: { command: 'npm run watch' } })
      observer.observe({ type: 'tool_execution_end', toolCallId: call, toolName: 'bash', result: { details: { job: { id: 'job1', state: 'running' } } } })
    }
    launch('call-a')
    launch('call-b')
    expect(observer.sessionWork().tasks).toHaveLength(2)
    // Legacy terminal evidence only names job1; with two launches it must not guess one.
    observer.observe(notice('job1 exited 0 · 1s'))
    expect(observer.sessionWork().tasks.every((task) => task.state === 'running')).toBe(true)
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-b', job: { id: 'job1', state: 'exited', exitCode: 0 } }
    } })
    expect(observer.tasks.task('job1', 'job:call-b')?.state).toBe('complete')
    expect(observer.tasks.task('job1', 'job:call-a')?.state).toBe('running')
    expect(observer.sessionWork().tasks).toHaveLength(2)
    observer.dispose()
  })

  it('does not attribute a late receipt without toolCallId to the newest launch when a job id is reused', () => {
    const { observer } = setup()
    const launch = (call: string) => {
      observer.observe({ type: 'tool_execution_start', toolCallId: call, toolName: 'bash', args: { command: 'npm run watch' } })
      observer.observe({ type: 'tool_execution_end', toolCallId: call, toolName: 'bash', result: { details: { job: { id: 'job1', state: 'running' } } } })
    }
    launch('call-old')
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-old', job: { id: 'job1', state: 'exited', exitCode: 0, elapsed: '1s' } }
    } })
    launch('call-new')
    // The old launch is terminal and the new one is active; receipts lacking toolCallId
    // cannot tell which launch they belong to and must leave the active row alone.
    observer.observe(notice('job1 still starting'))
    expect(observer.tasks.task('job1', 'job:call-new')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    observer.observe(notice('job1 exited 0 · 1s'))
    expect(observer.tasks.task('job1', 'job:call-new')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { job: { id: 'job1', state: 'exited', exitCode: 0, elapsed: '1s' } }
    } })
    expect(observer.tasks.task('job1', 'job:call-new')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(observer.tasks.task('job1', 'job:call-old')).toMatchObject({ state: 'complete', exitCode: 0 })
    observer.dispose()
  })

  it('keeps a command failure from inferring failure for a worker or the parent run', () => {
    const { observer, onWake } = setup()
    observer.observe({ type: 'tool_execution_start', toolCallId: 'sub-1', toolName: 'subagent', args: { description: 'worker' } })
    observer.observe({ type: 'tool_execution_end', toolCallId: 'sub-1', toolName: 'subagent', result: { details: { asyncId: 'async-1', status: 'running' } } })
    observer.observe({ type: 'tool_execution_start', toolCallId: 'bash-1', toolName: 'bash', args: { command: 'false' } })
    observer.observe({ type: 'tool_execution_end', toolCallId: 'bash-1', toolName: 'bash', result: { details: { job: { id: 'job1', state: 'running' } } } })
    observer.observe({ type: 'agent_settled' })
    observer.observe({ type: 'message_end', message: { role: 'custom', customType: 'background-job',
      details: { job: { id: 'job1', state: 'failed', exitCode: 1 } } } })
    expect(observer.tasks.task('job1', 'job:bash-1')?.state).toBe('failed')
    expect(observer.tasks.task('async-1')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(observer.backgroundPinIds()).toEqual(['async-1'])
    expect(onWake).not.toHaveBeenCalled()
    observer.dispose()
  })

  it('keeps a structured exit without a usable exit code unknown and inactive until a later receipt confirms it', () => {
    const { observer, onWake } = setup()
    const launch = (call: string, job: Record<string, unknown>) => {
      observer.observe({ type: 'tool_execution_start', toolCallId: call, toolName: 'bash', args: { command: 'npm run build' } })
      observer.observe({ type: 'tool_execution_end', toolCallId: call, toolName: 'bash', result: { details: { job } } })
    }
    launch('c-missing', { id: 'job11', state: 'exited' })
    launch('c-null', { id: 'job12', state: 'exited', exitCode: null })
    launch('c-string', { id: 'job13', state: 'exited', exitCode: '0' })
    launch('c-range', { id: 'job14', state: 'exited', exitCode: 999 })
    observer.observe({ type: 'agent_settled' })
    expect(observer.sessionWork().tasks).toMatchObject([
      { taskId: 'job11', state: 'unknown', status: 'unconfirmed' },
      { taskId: 'job12', state: 'unknown', status: 'unconfirmed' },
      { taskId: 'job13', state: 'unknown', status: 'unconfirmed' },
      { taskId: 'job14', state: 'unknown', status: 'unconfirmed' }
    ])
    expect(observer.sessionWork().tasks.every((task) => task.exitCode === undefined)).toBe(true)
    expect(observer.sessionWork().phase).toBe('inactive')
    expect(observer.backgroundPinIds()).toEqual([])
    expect(observer.tasks.pending).toBe(false)
    expect(onWake).not.toHaveBeenCalled()
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'c-null', job: { id: 'job12', state: 'exited', exitCode: 0, elapsed: '8s' } }
    } })
    expect(observer.tasks.task('job12', 'job:c-null')).toMatchObject({ state: 'complete', exitCode: 0, elapsed: '8s' })
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'c-string', job: { id: 'job13', state: 'exited', exitCode: 2 } }
    } })
    expect(observer.tasks.task('job13', 'job:c-string')).toMatchObject({ state: 'failed', exitCode: 2 })
    // A late running receipt cannot reopen the already exited attempt.
    launch('c-missing', { id: 'job11', state: 'running' })
    expect(observer.tasks.task('job11', 'job:c-missing')?.state).toBe('unknown')
    observer.dispose()
  })

  it('keeps a legacy exited null headline unknown and inactive until a later receipt confirms it', () => {
    const { observer, onWake } = setup()
    start(observer, 'job2')
    observer.observe({ type: 'agent_settled' })
    observer.observe(notice('job2 exited null · 12s'))
    expect(observer.tasks.task('job2')).toMatchObject({ state: 'unknown', elapsed: '12s' })
    expect(observer.tasks.task('job2')?.exitCode).toBeUndefined()
    expect(observer.sessionWork().tasks).toMatchObject([{ taskId: 'job2', state: 'unknown', status: 'unconfirmed' }])
    expect(observer.sessionWork().phase).toBe('inactive')
    expect(observer.backgroundPinIds()).toEqual([])
    expect(observer.tasks.pending).toBe(false)
    expect(onWake).not.toHaveBeenCalled()
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-job2', job: { id: 'job2', state: 'exited', exitCode: 3, elapsed: '12s' } }
    } })
    expect(observer.tasks.task('job2')).toMatchObject({ state: 'failed', exitCode: 3 })
    observer.dispose()
  })

  it('restores confirmed evidence when a structured running receipt follows an unparseable legacy notice', () => {
    const { observer } = setup()
    observer.observe({ type: 'tool_execution_start', toolCallId: 'call-auto', toolName: 'bash', args: { command: 'sleep 30' } })
    observer.observe({ type: 'tool_execution_end', toolCallId: 'call-auto', toolName: 'bash', result: { details: { job: { id: 'job7', state: 'running' } } } })
    observer.observe({ type: 'agent_settled' })
    observer.observe(notice('job7 still running'))
    expect(observer.tasks.task('job7', 'job:call-auto')).toMatchObject({ state: 'running', evidence: 'unconfirmed' })
    expect(observer.backgroundPinIds()).toEqual([])
    // The same live attempt is later confirmed by a structured running receipt without elapsed.
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-auto', job: { id: 'job7', state: 'running' } }
    } })
    expect(observer.tasks.task('job7', 'job:call-auto')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(observer.backgroundPinIds()).toEqual(['job:call-auto'])
    expect(observer.tasks.pending).toBe(true)
    observer.dispose()
  })

  it('keeps an unparseable legacy completion as an evidence gap instead of guessing success', () => {
    const { observer } = setup()
    start(observer)
    observer.observe(notice('job2 completed'))
    observer.observe({ type: 'message_end', message: { role: 'custom', customType: 'background-job',
      details: { headline: 'job2 exited 0', error: false } } })
    expect(observer.tasks.task('job2')).toMatchObject({ state: 'running', evidence: 'unconfirmed' })
    observer.observe(notice('job2 exited 0 · 1s'))
    expect(observer.tasks.task('job2')).toMatchObject({ state: 'complete', evidence: 'confirmed' })
    observer.dispose()
  })

  it('completes missing metadata on a same-attempt terminal receipt without overwriting its result', () => {
    const { observer } = setup()
    const launch = (call: string, job: Record<string, unknown>) => {
      observer.observe({ type: 'tool_execution_start', toolCallId: call, toolName: 'bash', args: { command: 'npm run build' } })
      observer.observe({ type: 'tool_execution_end', toolCallId: call, toolName: 'bash', result: { details: { job } } })
    }
    launch('call-short', { id: 'job5', state: 'exited', exitCode: 0 })
    expect(observer.tasks.task('job5', 'job:call-short')).toMatchObject({ state: 'complete', exitCode: 0 })
    expect(observer.tasks.task('job5', 'job:call-short')?.elapsed).toBeUndefined()
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-short', job: { id: 'job5', state: 'exited', exitCode: 0, elapsed: '12s' } }
    } })
    expect(observer.tasks.task('job5', 'job:call-short')).toMatchObject({
      state: 'complete', exitCode: 0, elapsed: '12s', evidence: 'confirmed'
    })
    // A conflicting terminal outcome or a different duration never rewrites the recorded result.
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-short', job: { id: 'job5', state: 'failed', exitCode: 1, elapsed: '99s' } }
    } })
    expect(observer.tasks.task('job5', 'job:call-short')).toMatchObject({
      state: 'complete', exitCode: 0, elapsed: '12s'
    })
    expect(observer.sessionWork().tasks).toHaveLength(1)
    observer.dispose()
  })

  it('backfills terminal metadata only on the matching attempt, never across launches of a reused job id', () => {
    const { observer } = setup()
    const launch = (call: string, job: Record<string, unknown>) => {
      observer.observe({ type: 'tool_execution_start', toolCallId: call, toolName: 'bash', args: { command: 'npm run build' } })
      observer.observe({ type: 'tool_execution_end', toolCallId: call, toolName: 'bash', result: { details: { job } } })
    }
    launch('call-old', { id: 'job6', state: 'failed' })
    launch('call-new', { id: 'job6', state: 'running' })
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-old', job: { id: 'job6', state: 'failed', exitCode: 2, elapsed: '4s' } }
    } })
    expect(observer.tasks.task('job6', 'job:call-old')).toMatchObject({
      state: 'failed', exitCode: 2, elapsed: '4s'
    })
    expect(observer.tasks.task('job6', 'job:call-new')).toMatchObject({ state: 'running' })
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-new', job: { id: 'job6', state: 'exited', exitCode: 9, elapsed: '9s' } }
    } })
    expect(observer.tasks.task('job6', 'job:call-old')).toMatchObject({
      state: 'failed', exitCode: 2, elapsed: '4s'
    })
    expect(observer.tasks.task('job6', 'job:call-new')).toMatchObject({
      state: 'failed', exitCode: 9, elapsed: '9s'
    })
    observer.dispose()
  })

  it('records a terminal legacy headline with surrounding whitespace instead of downgrading the row', () => {
    const { observer, onWake } = setup()
    start(observer, 'job2')
    start(observer, 'job3')
    observer.observe({ type: 'agent_settled' })
    observer.observe(notice(' job2 exited 0 · 1s'))
    observer.observe(notice('job3 failed · 2s '))
    expect(observer.tasks.task('job2')).toMatchObject({ state: 'complete', exitCode: 0, elapsed: '1s', evidence: 'confirmed' })
    expect(observer.tasks.task('job3')).toMatchObject({ state: 'failed', elapsed: '2s', evidence: 'confirmed' })
    expect(observer.backgroundPinIds()).toEqual([])
    expect(onWake).not.toHaveBeenCalled()
    observer.dispose()
  })

  it('uses event provenance when a structured terminal receipt resolves a tracked command', () => {
    const { observer } = setup()
    observer.observe({ type: 'tool_execution_start', toolCallId: 'call-auto', toolName: 'bash', args: { command: 'npm run build' } })
    observer.observe({ type: 'tool_execution_end', toolCallId: 'call-auto', toolName: 'bash', result: { details: { job: { id: 'job7', state: 'running' } } } })
    expect(observer.tasks.task('job7', 'job:call-auto')?.source).toBe('tool')
    observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-auto', job: { id: 'job7', state: 'exited', exitCode: 0, elapsed: '12s' } }
    } })
    expect(observer.tasks.task('job7', 'job:call-auto')).toMatchObject({
      state: 'complete', exitCode: 0, elapsed: '12s', evidence: 'confirmed', source: 'event'
    })
    // A later tool receipt keeps tool provenance when it does not move the terminal row.
    observer.observe({ type: 'tool_execution_end', toolCallId: 'call-auto', toolName: 'bash', result: { details: { job: { id: 'job7', state: 'exited', exitCode: 0, elapsed: '12s' } } } })
    expect(observer.tasks.task('job7', 'job:call-auto')?.source).toBe('event')
    observer.dispose()
  })

  it('consumes duplicate, conflicting and untracked background-job receipts privately without mutating rows', () => {
    const { observer, onWake } = setup()
    const views: unknown[] = []
    observer.bind({ sessionId: 'session', runId: 'launch', onWake, onView: (view) => views.push(view) })
    start(observer)
    observer.observe({ type: 'agent_settled' })
    expect(observer.observe(notice('job2 exited 0 · 1s'))).toBe('private')
    expect(observer.tasks.task('job2')).toMatchObject({ state: 'complete', exitCode: 0, elapsed: '1s' })
    const viewsAtTerminal = views.length
    const tasksAtTerminal = JSON.stringify(observer.sessionWork().tasks)
    expect(observer.observe(notice('job2 exited 0 · 1s'))).toBe('private')
    expect(observer.observe(notice('job2 failed · 2s', true))).toBe('private')
    expect(observer.observe(notice('job9 exited 0 · 1s'))).toBe('private')
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job', details: { last: 'SECRET' }
    } })).toBe('private')
    expect(views).toHaveLength(viewsAtTerminal)
    expect(JSON.stringify(observer.sessionWork().tasks)).toBe(tasksAtTerminal)
    expect(observer.tasks.task('job2')).toMatchObject({
      state: 'complete', exitCode: 0, elapsed: '1s', evidence: 'confirmed'
    })
    expect(observer.sessionWork().tasks).toHaveLength(1)
    expect(onWake).not.toHaveBeenCalled()
    expect(JSON.stringify([observer.sessionWork(), observer.tasks.wire('session')])).not.toContain('SECRET')
    observer.dispose()
  })

  it('consumes ambiguous and unattributable receipts for reused job ids privately without guessing a launch', () => {
    const { observer, onWake } = setup()
    const views: unknown[] = []
    observer.bind({ sessionId: 'session', runId: 'launch', onWake, onView: (view) => views.push(view) })
    const launch = (call: string) => {
      observer.observe({ type: 'tool_execution_start', toolCallId: call, toolName: 'bash', args: { command: 'npm run watch' } })
      observer.observe({ type: 'tool_execution_end', toolCallId: call, toolName: 'bash', result: { details: { job: { id: 'job1', state: 'running' } } } })
    }
    launch('call-a')
    launch('call-b')
    observer.observe({ type: 'agent_settled' })
    const viewsAtStart = views.length
    const tasksAtStart = JSON.stringify(observer.sessionWork().tasks)
    expect(observer.observe(notice('job1 exited 0 · 1s'))).toBe('private')
    expect(observer.observe(notice('job1 still starting'))).toBe('private')
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { last: 'SECRET', job: { id: 'job1', state: 'exited', exitCode: 0, elapsed: '1s' } }
    } })).toBe('private')
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { last: 'SECRET', toolCallId: 'call-unknown', job: { id: 'job1', state: 'exited', exitCode: 0 } }
    } })).toBe('private')
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-a', job: { id: 'job2', state: 'exited', exitCode: 0 } }
    } })).toBe('private')
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job',
      details: { toolCallId: 'call-a', job: { id: 'job1', state: 'bogus' } }
    } })).toBe('private')
    expect(views).toHaveLength(viewsAtStart)
    expect(JSON.stringify(observer.sessionWork().tasks)).toBe(tasksAtStart)
    expect(observer.tasks.task('job1', 'job:call-a')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(observer.tasks.task('job1', 'job:call-b')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(onWake).not.toHaveBeenCalled()
    expect(JSON.stringify([observer.sessionWork(), observer.tasks.wire('session')])).not.toContain('SECRET')
    observer.dispose()
  })

  it('keeps duplicate and conflicting structured receipts private without rewriting a terminal row', () => {
    const { observer, onWake } = setup()
    const views: unknown[] = []
    observer.bind({ sessionId: 'session', runId: 'launch', onWake, onView: (view) => views.push(view) })
    observer.observe({ type: 'tool_execution_start', toolCallId: 'call-auto', toolName: 'bash', args: { command: 'npm run build --token SECRET' } })
    observer.observe({ type: 'tool_execution_end', toolCallId: 'call-auto', toolName: 'bash', result: { details: { job: { id: 'job7', state: 'running' } } } })
    observer.observe({ type: 'agent_settled' })
    const receipt = (job: Record<string, unknown>) => ({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job', details: { last: 'SECRET', toolCallId: 'call-auto', job }
    } })
    expect(observer.observe(receipt({ id: 'job7', state: 'exited', exitCode: 0, elapsed: '12s' }))).toBe('private')
    expect(observer.tasks.task('job7', 'job:call-auto')).toMatchObject({ state: 'complete', exitCode: 0, elapsed: '12s' })
    const viewsAtTerminal = views.length
    const tasksAtTerminal = JSON.stringify(observer.sessionWork().tasks)
    expect(observer.observe(receipt({ id: 'job7', state: 'exited', exitCode: 0, elapsed: '12s' }))).toBe('private')
    expect(observer.observe(receipt({ id: 'job7', state: 'failed', exitCode: 1, elapsed: '99s' }))).toBe('private')
    expect(observer.observe(receipt({ id: 'job7', state: 'running' }))).toBe('private')
    expect(views).toHaveLength(viewsAtTerminal)
    expect(JSON.stringify(observer.sessionWork().tasks)).toBe(tasksAtTerminal)
    expect(observer.tasks.task('job7', 'job:call-auto')).toMatchObject({
      state: 'complete', exitCode: 0, elapsed: '12s', evidence: 'confirmed'
    })
    expect(onWake).not.toHaveBeenCalled()
    expect(JSON.stringify([observer.sessionWork(), observer.tasks.wire('session')])).not.toContain('SECRET')
    observer.dispose()
  })

  it('leaves ordinary message_end frames public while task and job receipts are private', () => {
    const { observer } = setup()
    expect(observer.observe({ type: 'message_end', message: { role: 'assistant', content: 'job2 exited 0 · 1s' } })).toBe('public')
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'subagent-notify', content: 'New child finished'
    } })).toBe('private')
    expect(observer.observe({ type: 'message_end', message: {
      role: 'custom', customType: 'background-job', content: 'job2 failed · 1s', details: { last: 'SECRET' }
    } })).toBe('private')
    expect(observer.sessionWork().tasks).toEqual([])
    expect(observer.backgroundPinIds()).toEqual([])
    observer.dispose()
  })

  it('does not downgrade a legacy job when a structured job id only shares its prefix', () => {
    const { observer } = setup()
    start(observer, 'job1')
    observer.observe({ type: 'tool_execution_start', toolCallId: 'call-structured', toolName: 'bash', args: { command: 'npm run build' } })
    observer.observe({ type: 'tool_execution_end', toolCallId: 'call-structured', toolName: 'bash',
      result: { details: { job: { id: 'job1-build', state: 'running' } } } })
    observer.observe(notice('job1-build exited 0 · 1s'))
    expect(observer.tasks.task('job1')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(observer.tasks.task('job1-build', 'job:call-structured')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(observer.backgroundPinIds()).toEqual(['job:call-job1', 'job:call-structured'])
    observer.dispose()
  })
})
