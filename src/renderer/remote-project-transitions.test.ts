import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ActiveRun } from '@shared/trace'
import { projectLiveRun } from './components/RemoteChatPresentation'
import { retryRemoteProject } from './components/RemoteProjectChat'
import { desktopConnectionsSnapshot, refreshDesktopConnections } from './desktop-connections-store'
import { deferProjectRefresh, projectHistorySignal } from './remote-project-history'
import { mergeRemoteTrace } from './remote-trace'

const trace = (runId: string): ActiveRun => ({
  runId, userText: 'working', done: false, items: [],
  pendingQuestions: [{ runId, questionId: 'question', questions: [] }]
})
const status = (runId: string, scryRunId: string) => ({ runId, scryRunId, state: 'dispatched' as const })

describe('paired project transitions', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('publishes the action target and question together only after the new trace is confirmed', () => {
    const old = trace('trace-a')
    const a = status('ledger-a', old.runId)
    const b = status('ledger-b', 'trace-b')
    expect(projectLiveRun(a.runId, a, a.runId, old)).toEqual({ controlRunId: a.runId, run: old })
    expect(projectLiveRun(b.runId, a, a.runId, old)).toBeNull()
    expect(projectLiveRun(b.runId, b, a.runId, old)).toBeNull()
    expect(projectLiveRun(b.runId, b, a.runId, trace(b.scryRunId))).toBeNull()
    expect(projectLiveRun(b.runId, b, b.runId, old)).toBeNull()
    const blank = mergeRemoteTrace(null, { kind: 'snapshot', run: null })
    if (blank.kind !== 'applied') throw new Error('missing reset')
    expect(projectLiveRun(b.runId, b, b.runId, blank.view?.run ?? null)).toBeNull()
    const next = trace(b.scryRunId)
    const mixed = { ...next, pendingQuestions: [...old.pendingQuestions!, ...next.pendingQuestions!] }
    expect(projectLiveRun(b.runId, b, b.runId, mixed)).toEqual({ controlRunId: b.runId, run: next })
    expect(projectLiveRun(b.runId, { ...b, state: 'settled' }, b.runId, next)).toBeNull()
    expect(projectLiveRun(b.runId, b, b.runId, { ...next, done: true })).toBeNull()
  })

  it('refreshes idle-to-idle completions independently for the main conversation and the selected task', () => {
    const main = { rootId: 'main', cwd: '/project', tasks: [], hasMore: false, historyRevision: 0 }
    const task = { taskId: 'task', title: 'work', parentRunId: 'parent', status: 'waiting' as const, historyRevision: 3 }
    for (const owner of [main, task]) {
      const after = { ...owner, historyRevision: owner.historyRevision + 1 }
      expect(projectHistorySignal(owner)).not.toBe(projectHistorySignal(after))
      expect(projectHistorySignal({ ...owner })).toBe(projectHistorySignal(owner))
      expect(projectHistorySignal({ ...owner, activeRunId: 'live' })).toBe(projectHistorySignal({ ...after, activeRunId: 'live' }))
      const legacy = { ...owner, historyRevision: undefined }
      expect(projectHistorySignal(legacy)).not.toBe(projectHistorySignal({ ...legacy }))
    }
  })

  it('leaves a loaded history window intact while reading older turns or awaiting an older page', () => {
    expect(deferProjectRefresh(true, false, false)).toBe(true)
    expect(deferProjectRefresh(true, true, true)).toBe(true)
    expect(deferProjectRefresh(true, true, false)).toBe(false)
    expect(deferProjectRefresh(false, false, false)).toBe(false)
  })

  it('retries connection discovery if the initial list read failed before a project reader existed', async () => {
    const list = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([{ id: 'h', state: 'connected' }])
    vi.stubGlobal('window', { scry: { desktopRemote: { list } } })
    await refreshDesktopConnections()
    expect(desktopConnectionsSnapshot().error).toBeTruthy()
    await retryRemoteProject(false)
    expect(list).toHaveBeenCalledTimes(2)
    expect(desktopConnectionsSnapshot()).toMatchObject({ connections: [{ id: 'h', state: 'connected' }], error: null })
    const read = vi.fn()
    await retryRemoteProject(true, read)
    expect(read).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledTimes(2)
  })
})
