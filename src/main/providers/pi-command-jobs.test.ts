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
    expect(observer.sessionWork().tasks).toMatchObject([{ status: 'unconfirmed' }])
  })
})
