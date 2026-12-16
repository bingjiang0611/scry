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
    tasks: [task()], coverage: 'partial', taskStop: 'available', ...overrides
  }
}

function event(backgroundWork: BackgroundWork): TraceEvent {
  return {
    id: `event-${backgroundWork.revision}`, ts: new Date(backgroundWork.lastEventAt).toISOString(),
    runId: 'run-1', kind: 'harness', stage: 'runtime:background_work', backgroundWork
  }
}

async function identity(): Promise<PiTaskStatusIdentity> {
  const userDataDir = await mkdtemp(join(tmpdir(), 'scry-task-status-'))
  dirs.push(userDataDir)
  return { userDataDir, providerId: 'pi', agentProfileId: 'pi:profile', cwd: '/repo', sessionId: 'session-1' }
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

  it('ignores a file belonging to another session and survives a corrupt file', async () => {
    const id = await identity()
    await persistPiTaskStatus(id, work({ tasks: [task({ state: 'complete' })] }))
    expect(await readPiTaskStatus({ ...id, sessionId: 'session-2' })).toBeNull()
    await writeFile(taskStatusPath(id), '{corrupt')
    expect(await readPiTaskStatus(id)).toBeNull()
  })
})
