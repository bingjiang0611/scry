import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BackgroundTask, BackgroundWork } from '../shared/background-work'
import type { TraceEvent } from '../shared/trace'
import { latestBackground } from './remote/history-reader'
import {
  applyPiTaskStatusToTurns, mergePiTaskWork, persistPiTaskStatus, readPiTaskStatus, taskStatusPath,
  type PiTaskStatusIdentity
} from './pi-task-status-store'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function task(overrides: Partial<BackgroundTask> = {}): BackgroundTask {
  return {
    taskId: 'task-1', attemptId: 'attempt-1', originRunId: 'run-1', toolUseId: 'tool-1',
    tool: 'Agent', description: 'worker', observedAt: 100, state: 'running', canStop: true, ...overrides
  }
}

function work(overrides: Partial<BackgroundWork> = {}): BackgroundWork {
  return {
    providerId: 'pi', phase: 'waiting', quiet: false, lastEventAt: 100, revision: 1,
    tasks: [task()], complete: true, coverage: 'partial', taskStop: 'available', ...overrides
  }
}

function event(backgroundWork: BackgroundWork): TraceEvent {
  return {
    id: `event-${backgroundWork.revision}`, ts: new Date(backgroundWork.lastEventAt).toISOString(),
    runId: 'run-1', kind: 'harness', stage: 'runtime:background_work', backgroundWork
  }
}

async function identity(providerId: 'pi' | 'rotom' = 'pi'): Promise<PiTaskStatusIdentity> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'scry-task-status-'))
  dirs.push(userDataDir)
  return { userDataDir, providerId, agentProfileId: `${providerId}:profile`, cwd: '/repo', sessionId: 'session-1' }
}

describe('pi task status persistence', () => {
  it('keeps the terminal task state when a late snapshot arrives after the run was archived', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({ phase: 'inactive', revision: 2, tasks: [task({ state: 'complete', canStop: false })] }))

    const archived = [{ runId: 'run-1', items: [event(work({ revision: 1 }))] }]
    applyPiTaskStatusToTurns(archived, await readPiTaskStatus(id))

    expect(archived[0].items).toHaveLength(1)
    expect(archived[0].items[0].backgroundWork?.tasks[0].state).toBe('complete')
    expect(archived[0].items[0].backgroundWork?.phase).toBe('inactive')
    expect(archived[0].items[0].backgroundWork?.taskStop).toBe('unavailable')
  })

  it('adds a projected card when the archived turn has no background event yet', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({ phase: 'inactive', revision: 5, lastEventAt: 500, tasks: [task({ state: 'failed', canStop: false })] }))
    const archived = [{ runId: 'run-1', items: [] as TraceEvent[] }]

    applyPiTaskStatusToTurns(archived, await readPiTaskStatus(id))

    expect(archived[0].items).toHaveLength(1)
    expect(archived[0].items[0].backgroundWork?.tasks[0]).toMatchObject({ state: 'failed', originRunId: 'run-1' })
    expect(archived[0].items[0].ts).toBe(new Date(500).toISOString())
  })

  it('does not let a stale running event overwrite a terminal task', () => {
    const merged = mergePiTaskWork(
      work({ phase: 'inactive', revision: 9, tasks: [task({ state: 'stopped' })] }),
      work({ phase: 'working', revision: 3, lastEventAt: 50, tasks: [task({ state: 'running' })] })
    )
    expect(merged.tasks).toHaveLength(1)
    expect(merged.tasks[0].state).toBe('stopped')
    expect(merged.phase).toBe('inactive')
  })

  it('deduplicates attempts and keeps independently completed tasks', () => {
    const merged = mergePiTaskWork(
      work({ tasks: [task({ taskId: 'a', attemptId: '1', state: 'complete' }), task({ taskId: 'b', attemptId: '1', state: 'running' })] }),
      work({ revision: 4, tasks: [task({ taskId: 'a', attemptId: '1', state: 'running' }), task({ taskId: 'b', attemptId: '1', state: 'failed' })] })
    )
    expect(merged.tasks.map((item) => [item.taskId, item.state])).toEqual([['a', 'complete'], ['b', 'failed']])
  })

  it('drops a tool-call wrapper that duplicates its concrete task', () => {
    const merged = mergePiTaskWork(undefined, work({ tasks: [
      task({ taskId: 'tool:tool-1', toolUseId: 'tool-1', state: 'running' }),
      task({ taskId: 'task-1', toolUseId: 'tool-1', state: 'complete' })
    ] }))
    expect(merged.tasks.map((item) => item.taskId)).toEqual(['task-1'])
    expect(merged.phase).toBe('inactive')
  })

  it('does not keep a vanished running row as running', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({ revision: 2, tasks: [
      task({ taskId: 'gone', attemptId: 'gone', state: 'running' }),
      task({ taskId: 'kept', attemptId: 'kept', state: 'running' })
    ] }))
    await persistPiTaskStatus(id, work({ revision: 3, lastEventAt: 200, tasks: [
      task({ taskId: 'kept', attemptId: 'kept', state: 'complete' })
    ] }))
    const status = await readPiTaskStatus(id)
    const gone = status?.runs['run-1'].work.tasks.find((item) => item.taskId === 'gone')
    expect(gone?.state).toBe('unknown')
    expect(gone?.status).toBe('unconfirmed')
    expect(status?.runs['run-1'].work.tasks.find((item) => item.taskId === 'kept')?.state).toBe('complete')
  })

  it('treats a lost row as terminal and inactive instead of waiting', () => {
    const merged = mergePiTaskWork(undefined, work({
      phase: 'inactive', revision: 5, lastEventAt: 500,
      tasks: [task({ state: 'lost', canStop: false })]
    }))
    expect(merged).toMatchObject({ phase: 'inactive', taskStop: 'unavailable' })
    expect(merged.tasks[0]).toMatchObject({ state: 'lost', canStop: false })
  })

  it('keeps a lost row through stale running snapshots and later complete omissions', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({
      revision: 5, lastEventAt: 500, phase: 'inactive',
      tasks: [task({ state: 'lost', canStop: false })]
    }))
    await persistPiTaskStatus(id, work({
      revision: 2, lastEventAt: 200, phase: 'working',
      tasks: [task({ state: 'running', canStop: true })]
    }))
    await persistPiTaskStatus(id, work({
      revision: 6, lastEventAt: 600, phase: 'inactive', complete: true, tasks: []
    }), 'run-1')

    const stored = (await readPiTaskStatus(id))?.runs['run-1'].work
    expect(stored?.tasks[0]).toMatchObject({ state: 'lost', canStop: false })
    expect(stored?.phase).toBe('inactive')
  })

  it('keeps an unconfirmed unknown row inactive through reopen and projection', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({
      revision: 2, lastEventAt: 200,
      tasks: [task({ state: 'running', canStop: true })]
    }))
    await persistPiTaskStatus(id, work({
      revision: 3, lastEventAt: 300, phase: 'inactive', complete: true, tasks: []
    }), 'run-1')

    const snapshot = await readPiTaskStatus(id)
    const stored = snapshot?.runs['run-1'].work
    expect(stored?.tasks[0]).toMatchObject({ state: 'unknown', status: 'unconfirmed', canStop: false })
    expect(stored?.phase).toBe('inactive')

    const turns = [{ runId: 'run-1', items: [event(work({ revision: 1, lastEventAt: 100 }))] }]
    applyPiTaskStatusToTurns(turns, snapshot)
    expect(turns[0].items[0].backgroundWork).toMatchObject({ phase: 'inactive', taskStop: 'unavailable' })
    expect(turns[0].items[0].backgroundWork?.tasks[0].state).toBe('unknown')
  })

  it('projects a persisted lost task as lost and inactive after reopen', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({
      revision: 4, lastEventAt: 400, phase: 'inactive',
      tasks: [task({ state: 'lost', canStop: false })]
    }))

    const snapshot = await readPiTaskStatus(id)
    expect(snapshot?.runs['run-1'].work).toMatchObject({ phase: 'inactive', taskStop: 'unavailable' })
    expect(snapshot?.runs['run-1'].work.tasks[0]).toMatchObject({ state: 'lost', canStop: false })

    const turns = [{ runId: 'run-1', items: [event(work({ revision: 1, lastEventAt: 100 }))] }]
    applyPiTaskStatusToTurns(turns, snapshot)
    expect(turns[0].items[0].backgroundWork).toMatchObject({ phase: 'inactive', taskStop: 'unavailable' })
    expect(turns[0].items[0].backgroundWork?.tasks[0]).toMatchObject({ state: 'lost', canStop: false })
    expect(turns[0].items[0].backgroundWork?.tasks[0].state).not.toBe('complete')
  })

  it('keeps a lost task inactive in its own run while another run stays active', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({
      revision: 5, lastEventAt: 500, phase: 'working',
      tasks: [
        task({ taskId: 'lost', attemptId: 'lost', originRunId: 'run-1', state: 'lost', canStop: false }),
        task({ taskId: 'live', attemptId: 'live', originRunId: 'run-2', state: 'running', canStop: true })
      ]
    }))

    const snapshot = await readPiTaskStatus(id)
    expect(snapshot?.runs['run-1'].work).toMatchObject({ phase: 'inactive', taskStop: 'unavailable' })
    expect(snapshot?.runs['run-1'].work.tasks[0]).toMatchObject({ state: 'lost', canStop: false })
    expect(snapshot?.runs['run-2'].work).toMatchObject({ phase: 'waiting', taskStop: 'available' })
    expect(snapshot?.runs['run-2'].work.tasks[0]).toMatchObject({ state: 'running', canStop: true })
  })

  it('exposes the terminal state to the remote background summary', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({ phase: 'inactive', revision: 6, tasks: [task({ state: 'complete' })] }))
    const turns = [{ runId: 'run-1', items: [event(work({ revision: 1 }))] }]
    applyPiTaskStatusToTurns(turns, await readPiTaskStatus(id))
    expect(latestBackground(turns)).toMatchObject({ state: 'inactive', count: 1 })
  })

  it('stores runs separately and reconciles out-of-order snapshots by full identity', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({ revision: 2, tasks: [task({ originRunId: 'run-1', state: 'complete' })] }))
    await persistPiTaskStatus(id, work({
      revision: 1, lastEventAt: 90,
      tasks: [task({ originRunId: 'run-1', state: 'running' }), task({ taskId: 'task-2', attemptId: 'attempt-2', originRunId: 'run-2', state: 'failed' })]
    }))

    const status = await readPiTaskStatus(id)
    expect(status?.runs['run-1'].work.tasks[0].state).toBe('complete')
    expect(status?.runs['run-2'].work.tasks[0].state).toBe('failed')
    expect(JSON.parse(await readFile(taskStatusPath(id), 'utf8')).sessionId).toBe('session-1')
  })

  it('does not give a different profile ownership of an older run when the native id is reused', async () => {
    const first = await identity()
    const second = { ...first, agentProfileId: 'pi:other' }
    await persistPiTaskStatus(first, work({ tasks: [task({ state: 'complete' })] }))
    expect(await readPiTaskStatus(second)).toBeNull()
    await persistPiTaskStatus(second, work({ tasks: [task({ originRunId: 'run-2', state: 'lost' })] }))
    expect(Object.keys((await readPiTaskStatus(first))!.runs)).toEqual(['run-1'])
    expect(Object.keys((await readPiTaskStatus(second))!.runs)).toEqual(['run-2'])
    await persistPiTaskStatus(first, work({ tasks: [task({ state: 'running' })] }))
    expect((await readPiTaskStatus(first))?.runs['run-1'].work.tasks[0].state).toBe('complete')
    expect((await readPiTaskStatus(second))?.runs['run-2'].work.tasks[0].state).toBe('lost')
  })

  it('ignores a file belonging to another session and survives a corrupt file', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({ tasks: [task({ state: 'complete' })] }))
    expect(await readPiTaskStatus({ ...id, sessionId: 'session-2' })).toBeNull()
    await writeFile(taskStatusPath(id), '{corrupt')
    expect(await readPiTaskStatus(id)).toBeNull()
  })

  it('orders state and capability by evidence, not by the first observed timestamp', async () => {
    for (const revisions of [[2, 3], [3, 2]]) {
      const id = await identity()
      for (const revision of revisions) {
        await persistPiTaskStatus(id, work({
          revision, lastEventAt: revision * 100,
          tasks: [task({ observedAt: 100, state: 'running', canStop: revision === 2 })]
        }))
      }

      const status = await readPiTaskStatus(id)
      const stored = status?.runs['run-1'].work
      expect(status?.revision).toBe(3)
      expect(stored?.revision).toBe(3)
      expect(stored?.lastEventAt).toBe(300)
      expect(stored?.tasks[0]).toMatchObject({ state: 'running', canStop: false })
      expect(stored?.taskStop).toBe('unavailable')

      const turns = [{ runId: 'run-1', items: [event(work({ revision: 1, lastEventAt: 100 }))] }]
      applyPiTaskStatusToTurns(turns, status)
      expect(turns[0].items[0].backgroundWork?.tasks[0]).toMatchObject({ state: 'running', canStop: false })
      expect(turns[0].items[0].backgroundWork?.taskStop).toBe('unavailable')
    }
  })

  it('orders terminal states by evidence in both write directions', async () => {
    for (const revisions of [[4, 5], [5, 4]]) {
      const id = await identity()
      for (const revision of revisions) {
        await persistPiTaskStatus(id, work({
          revision, lastEventAt: revision * 100,
          tasks: [task({ state: revision === 4 ? 'stopped' : 'failed', canStop: false })]
        }))
      }
      const stored = (await readPiTaskStatus(id))?.runs['run-1'].work
      expect(stored?.revision).toBe(5)
      expect(stored?.tasks[0].state).toBe('failed')
      expect(stored?.tasks[0].canStop).toBe(false)

      const turns = [{ runId: 'run-1', items: [event(work({ revision: 1, lastEventAt: 100 }))] }]
      applyPiTaskStatusToTurns(turns, await readPiTaskStatus(id))
      expect(turns[0].items[0].backgroundWork).toMatchObject({ phase: 'inactive', taskStop: 'unavailable' })
      expect(turns[0].items[0].backgroundWork?.tasks[0]).toMatchObject({ state: 'failed', canStop: false })
    }
  })

  it('never reopens a terminal task with an older running row', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({
      revision: 5, lastEventAt: 500, phase: 'inactive',
      tasks: [task({ state: 'failed', canStop: false })]
    }))
    await persistPiTaskStatus(id, work({ revision: 2, lastEventAt: 200, tasks: [task({ state: 'running', canStop: true })] }))

    const stored = (await readPiTaskStatus(id))?.runs['run-1'].work
    expect(stored?.revision).toBe(5)
    expect(stored?.tasks[0]).toMatchObject({ state: 'failed', canStop: false })
    expect(stored?.phase).toBe('inactive')
  })

  it('accepts a late terminal row that corrects a running row', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({ revision: 2, lastEventAt: 200, tasks: [task({ state: 'running' })] }))
    await persistPiTaskStatus(id, work({
      revision: 5, lastEventAt: 500, phase: 'inactive',
      tasks: [task({ state: 'complete', canStop: false })]
    }))
    const stored = (await readPiTaskStatus(id))?.runs['run-1'].work
    expect(stored?.revision).toBe(5)
    expect(stored?.tasks[0].state).toBe('complete')
  })

  it('does not let an older snapshot erase newer row evidence', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({
      revision: 2, lastEventAt: 200,
      tasks: [task({ taskId: 'a', attemptId: 'a', state: 'running' })]
    }))
    await persistPiTaskStatus(id, work({
      revision: 3, lastEventAt: 300,
      tasks: [
        task({ taskId: 'a', attemptId: 'a', state: 'complete' }),
        task({ taskId: 'b', attemptId: 'b', state: 'running' })
      ]
    }))
    await persistPiTaskStatus(id, work({
      revision: 2, lastEventAt: 200,
      tasks: [task({ taskId: 'a', attemptId: 'a', state: 'running' })]
    }))

    const stored = (await readPiTaskStatus(id))?.runs['run-1'].work
    expect(stored?.tasks.find((item) => item.taskId === 'a')?.state).toBe('complete')
    expect(stored?.tasks.find((item) => item.taskId === 'b')?.state).toBe('running')
  })

  it('keeps tasks and attempts independent', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({
      revision: 2, lastEventAt: 200,
      tasks: [
        task({ taskId: 'a', attemptId: '1', state: 'running' }),
        task({ taskId: 'a', attemptId: '2', state: 'running' }),
        task({ taskId: 'b', attemptId: '1', state: 'running' })
      ]
    }))
    await persistPiTaskStatus(id, work({
      revision: 3, lastEventAt: 300, complete: false,
      tasks: [task({ taskId: 'a', attemptId: '1', state: 'failed', canStop: false })]
    }))

    const stored = (await readPiTaskStatus(id))?.runs['run-1'].work
    expect(stored?.tasks.map((item) => [item.taskId, item.attemptId, item.state])).toEqual([
      ['a', '1', 'failed'], ['a', '2', 'running'], ['b', '1', 'running']
    ])
  })

  it('marks a row missing from a newer complete snapshot as unconfirmed, but not from partial snapshots', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({
      revision: 2, lastEventAt: 200,
      tasks: [task({ taskId: 'a', attemptId: 'a', state: 'running' }), task({ taskId: 'b', attemptId: 'b', state: 'running' })]
    }))
    await persistPiTaskStatus(id, work({
      revision: 3, lastEventAt: 300, complete: false,
      tasks: [task({ taskId: 'a', attemptId: 'a', state: 'complete' })]
    }))
    let stored = (await readPiTaskStatus(id))?.runs['run-1'].work
    expect(stored?.tasks.find((item) => item.taskId === 'b')?.state).toBe('running')

    await persistPiTaskStatus(id, work({
      revision: 4, lastEventAt: 400, complete: true,
      tasks: [task({ taskId: 'a', attemptId: 'a', state: 'complete' })]
    }))
    stored = (await readPiTaskStatus(id))?.runs['run-1'].work
    expect(stored?.tasks.find((item) => item.taskId === 'b')).toMatchObject({
      state: 'unknown', status: 'unconfirmed', canStop: false
    })
  })

  it('does not infer completion from partial or empty messages', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({ revision: 2, lastEventAt: 200, tasks: [task({ state: 'running' })] }))
    await persistPiTaskStatus(id, work({ revision: 3, lastEventAt: 300, complete: false, tasks: [] }), 'run-1')
    let stored = (await readPiTaskStatus(id))?.runs['run-1'].work
    expect(stored?.tasks[0]).toMatchObject({ state: 'running', canStop: true })

    await persistPiTaskStatus(id, work({ revision: 4, lastEventAt: 400, complete: true, tasks: [] }), 'run-1')
    stored = (await readPiTaskStatus(id))?.runs['run-1'].work
    expect(stored?.tasks[0]).toMatchObject({ state: 'unknown', status: 'unconfirmed', canStop: false })
    expect(stored?.tasks[0].state).not.toBe('complete')
  })

  it('keeps the same version idempotent and cannot restore a withdrawn stop capability', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({
      revision: 3, lastEventAt: 300,
      tasks: [task({ state: 'running', canStop: false })]
    }))
    await persistPiTaskStatus(id, work({
      revision: 3, lastEventAt: 300,
      tasks: [task({ state: 'running', canStop: true })]
    }))
    const stored = (await readPiTaskStatus(id))?.runs['run-1'].work
    expect(stored?.tasks[0]).toMatchObject({ state: 'running', canStop: false })
  })

  it('treats a later evidence timestamp as a new process order even when revision resets', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({
      revision: 5, lastEventAt: 500,
      tasks: [task({ state: 'running', canStop: false })]
    }))
    await persistPiTaskStatus(id, work({
      revision: 1, lastEventAt: 600,
      tasks: [task({ state: 'running', canStop: true })]
    }))
    const stored = (await readPiTaskStatus(id))?.runs['run-1'].work
    expect(stored?.revision).toBe(5)
    expect(stored?.lastEventAt).toBe(600)
    expect(stored?.tasks[0]).toMatchObject({ state: 'running', canStop: true })

    const turns = [{ runId: 'run-1', items: [event(work({ revision: 1, lastEventAt: 100 }))] }]
    applyPiTaskStatusToTurns(turns, await readPiTaskStatus(id))
    expect(turns[0].items[0].backgroundWork?.tasks[0]).toMatchObject({ state: 'running', canStop: true })
  })

  it('projects each task with its own stored evidence instead of another task timestamp', async () => {
    const base = await identity()
    const taskT = task({ taskId: 'T', attemptId: 'a1', originRunId: 'R', toolUseId: 'tool', observedAt: 100, state: 'running', canStop: false })
    const taskB = task({ taskId: 'B', attemptId: 'a2', originRunId: 'R', toolUseId: 'tool-B', observedAt: 100, state: 'complete', canStop: false })
    const rev = (revision: number, tasks: BackgroundTask[], complete?: boolean) => work({
      providerId: 'pi', revision, lastEventAt: revision * 100, tasks, complete
    })
    const r2 = rev(2, [{ ...taskT, canStop: true }])
    const r3 = rev(3, [taskT])
    const r4 = rev(4, [{ ...taskT, state: 'stopped' }])
    const r5 = rev(5, [{ ...taskT, state: 'failed' }])
    const b6 = rev(6, [taskB])

    const project = async (sessionId: string, writes: BackgroundWork[], archived: BackgroundWork) => {
      const id = { ...base, sessionId }
      for (const incoming of writes) await persistPiTaskStatus(id, incoming, 'R')
      const turns = [{ runId: 'R', items: [event(archived)] }]
      applyPiTaskStatusToTurns(turns, await readPiTaskStatus(id))
      const view = await readPiTaskStatus(id)
      expect(view?.runs.R.evidence).toBeDefined()
      const merged = turns[0].items[0].backgroundWork
      return { task: merged?.tasks.find((item) => item.taskId === 'T'), phase: merged?.phase, taskStop: merged?.taskStop }
    }

    const onlyA = await project('onlyA', [r2], r3)
    const aandb = await project('AandB', [r2, b6], r3)
    const banda = await project('BandA', [b6, r2], r3)
    const full = await project('full', [r2, r3, b6], r3)
    const termA = await project('termA', [r4], r5)
    const termAandB = await project('termAandB', [r4, b6], r5)
    const sameVersion = await project('sameVersion', [r2, { ...r2, tasks: [taskT] }, r2], r2)
    const restart = await project('restart', [r2, { ...r3, revision: 1 }], r2)
    const missing = await project('missing', [r2, rev(6, [taskB], true)], r2)

    expect(onlyA.task).toMatchObject({ state: 'running', canStop: false })
    expect(aandb.task).toMatchObject({ state: 'running', canStop: false })
    expect(banda.task).toMatchObject({ state: 'running', canStop: false })
    expect(full.task).toMatchObject({ state: 'running', canStop: false })
    expect(termA.task).toMatchObject({ state: 'failed', canStop: false })
    expect(termAandB.task).toMatchObject({ state: 'failed', canStop: false })
    expect(sameVersion.task).toMatchObject({ state: 'running', canStop: false })
    expect(restart.task).toMatchObject({ state: 'running', canStop: false })
    expect(missing.task).toMatchObject({ state: 'unknown', status: 'unconfirmed', canStop: false })
  })

  it('keeps legacy stored rows without evidence from restoring a withdrawn stop capability', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({ revision: 2, lastEventAt: 200, tasks: [task({ state: 'running', canStop: true })] }))
    const taskB = task({ taskId: 'B', attemptId: 'a2', toolUseId: 'tool-B', state: 'complete', canStop: false })
    await persistPiTaskStatus(id, work({ revision: 6, lastEventAt: 600, tasks: [taskB], complete: undefined }))
    const snapshot = await readPiTaskStatus(id)
    delete snapshot?.runs['run-1'].evidence
    const turns = [{ runId: 'run-1', items: [event(work({ revision: 3, lastEventAt: 300, tasks: [task({ state: 'running', canStop: false })] }))] }]
    applyPiTaskStatusToTurns(turns, snapshot)
    expect(turns[0].items[0].backgroundWork?.tasks.find((item) => item.taskId === 'task-1'))
      .toMatchObject({ state: 'running', canStop: false })
  })

  it('isolates Rotom task status from Pi for the same cwd and native session id', async () => {
    const pi = await identity('pi')
    const rotom = { ...pi, providerId: 'rotom' as const, agentProfileId: 'rotom:profile' }
    expect(taskStatusPath(rotom)).not.toBe(taskStatusPath(pi))
    await persistPiTaskStatus(rotom, work({
      providerId: 'rotom', phase: 'inactive', revision: 2, lastEventAt: 200,
      tasks: [task({ taskId: 'rotom-task', state: 'complete', canStop: false })]
    }))
    expect(await readPiTaskStatus(pi)).toBeNull()
    const snapshot = await readPiTaskStatus(rotom)
    expect(snapshot).toMatchObject({ providerId: 'rotom', runs: { 'run-1': { work: { providerId: 'rotom' } } } })
    const rotomTurns = [{ runId: 'run-1', items: [event(work({ providerId: 'rotom', revision: 1 }))] }]
    applyPiTaskStatusToTurns(rotomTurns, snapshot)
    expect(rotomTurns[0].items[0].backgroundWork?.tasks[0].state).toBe('complete')
    const piTurns = [{ runId: 'run-1', items: [event(work({ providerId: 'pi', revision: 1 }))] }]
    applyPiTaskStatusToTurns(piTurns, snapshot)
    expect(piTurns[0].items).toHaveLength(1)
    expect(piTurns[0].items[0].backgroundWork?.providerId).toBe('pi')
  })
})
