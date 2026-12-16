import { beforeEach, describe, expect, it, vi } from 'vitest'

const appServer = vi.hoisted(() => ({
  request: vi.fn(),
  start: vi.fn(),
  onNotification: vi.fn(),
  onRequest: vi.fn(),
  failureForCurrentGeneration: vi.fn(),
  shutdown: vi.fn()
}))

vi.mock('./codex-app-server', () => ({
  CodexAppServerResponseError: class extends Error {},
  CodexAppServerClient: class {
    request = appServer.request
    requestRunning = appServer.request
    start = appServer.start
    onNotification = appServer.onNotification
    onRequest = appServer.onRequest
    failureForCurrentGeneration = appServer.failureForCurrentGeneration
    shutdown = appServer.shutdown
    pid = 123
    close() {}
  }
}))

vi.mock('../claude-locate', () => ({
  resolveRuntimeCliBin: () => '/bin/codex',
  runtimeCliEnv: () => ({}),
  shellEnv: () => ({})
}))

import { createCodexAdapter } from './codex'

describe('Codex live session', () => {
  beforeEach(() => {
    appServer.request.mockReset()
    appServer.start.mockReset().mockResolvedValue(undefined)
    appServer.onNotification.mockReset()
    appServer.onRequest.mockReset().mockReturnValue(() => {})
    appServer.failureForCurrentGeneration.mockReset().mockReturnValue(new Promise(() => {}))
    appServer.shutdown.mockReset().mockResolvedValue(undefined)
  })

  // C1: the thread this process already holds is the second turn's starting point. Asking the
  // Provider to resume it again every turn is what this closes.
  it('C1: starts the next turn on the loaded thread instead of resuming it again', async () => {
    let notify: ((method: string, params: unknown) => void) | undefined
    appServer.onNotification.mockImplementation((listener: (method: string, params: unknown) => void) => {
      notify = listener
      return () => {}
    })
    const turn = (params: { threadId: string }) => {
      notify?.('turn/completed', { threadId: params.threadId, turn: { status: 'completed' } })
    }
    appServer.request.mockImplementation(async (method: string, params: unknown) => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'thread/start') return { thread: { id: 'thread-live' }, model: 'reported-model' }
      if (method === 'thread/resume') return { thread: { id: (params as { threadId: string }).threadId } }
      if (method === 'turn/start') return { turn: { id: `turn-${(params as { threadId: string }).threadId}` } }
      throw new Error(`unexpected request: ${method}`)
    })
    const adapter = createCodexAdapter()

    const first = adapter.run({ runId: 'run-1', prompt: 'start', cwd: '/repo', attachments: [], emit: () => {} })
    await vi.waitFor(() => expect(appServer.request).toHaveBeenCalledWith('turn/start', expect.anything()))
    turn({ threadId: 'thread-live' })
    await first.promise

    const second = adapter.run({
      runId: 'run-2', prompt: 'continue', cwd: '/repo', resume: 'thread-live', attachments: [], emit: () => {}
    })
    await vi.waitFor(() => expect(appServer.request).toHaveBeenCalledWith(
      'turn/start', expect.objectContaining({ threadId: 'thread-live' })
    ))
    turn({ threadId: 'thread-live' })
    await second.promise

    expect(appServer.request.mock.calls.filter(([method]) => method === 'thread/resume')).toEqual([])
  })

  // Regression: a turn outlasting the idle window must keep its app-server. The turn's own
  // turn/start request settles the registry, and an unconditional idle arm would close the
  // process while the turn is still running.
  it('C1: finishes a turn that outlasts the idle window without closing its app-server', async () => {
    vi.useFakeTimers()
    vi.stubEnv('SCRY_CODEX_IDLE_MS', '1000')
    try {
      let notify: ((method: string, params: unknown) => void) | undefined
      appServer.onNotification.mockImplementation((listener: (method: string, params: unknown) => void) => {
        notify = listener
        return () => {}
      })
      appServer.request.mockImplementation(async (method: string, params: unknown) => {
        if (method === 'account/read') return { account: { type: 'chatgpt' } }
        if (method === 'thread/start') return { thread: { id: 'thread-slow' }, model: 'reported-model' }
        if (method === 'thread/resume') return { thread: { id: (params as { threadId: string }).threadId } }
        if (method === 'turn/start') return { turn: { id: 'turn-slow' } }
        throw new Error(`unexpected request: ${method}`)
      })
      const adapter = createCodexAdapter()
      const handle = adapter.run({ runId: 'run-slow', prompt: 'slow', cwd: '/repo', attachments: [], emit: () => {} })
      for (let index = 0; index < 20; index += 1) await vi.advanceTimersByTimeAsync(0)
      expect(appServer.request).toHaveBeenCalledWith('turn/start', expect.anything())

      await vi.advanceTimersByTimeAsync(5_000)
      expect(appServer.shutdown).not.toHaveBeenCalled()

      notify?.('turn/completed', { threadId: 'thread-slow', turn: { status: 'completed' } })
      await expect(handle.promise).resolves.toMatchObject({ status: 'completed' })
      await vi.advanceTimersByTimeAsync(1_001)
      expect(appServer.shutdown).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      vi.unstubAllEnvs()
    }
  })

  // C1/G4: reusing the thread must not reuse the previous turn's permission mode. The app-server
  // keeps a thread's sandbox from thread/start, so every turn has to carry the mode it runs under;
  // otherwise switching to the default sandbox silently keeps danger-full-access.
  it('C1: carries the turn permission sandbox onto a reused thread', async () => {
    let notify: ((method: string, params: unknown) => void) | undefined
    appServer.onNotification.mockImplementation((listener: (method: string, params: unknown) => void) => {
      notify = listener
      return () => {}
    })
    const turn = (params: { threadId: string }) => {
      notify?.('turn/completed', { threadId: params.threadId, turn: { status: 'completed' } })
    }
    appServer.request.mockImplementation(async (method: string, params: unknown) => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'thread/start') return { thread: { id: 'thread-live' }, model: 'reported-model' }
      if (method === 'thread/resume') return { thread: { id: (params as { threadId: string }).threadId } }
      if (method === 'turn/start') return { turn: { id: `turn-${(params as { threadId: string }).threadId}` } }
      throw new Error(`unexpected request: ${method}`)
    })
    const adapter = createCodexAdapter()
    const turns = () => appServer.request.mock.calls
      .filter(([method]) => method === 'turn/start')
      .map(([, params]) => (params as { sandboxPolicy?: unknown }).sandboxPolicy)

    const first = adapter.run({
      runId: 'run-1', prompt: 'start', cwd: '/repo', attachments: [], permissionMode: 'full_access', emit: () => {}
    })
    await vi.waitFor(() => expect(appServer.request).toHaveBeenCalledWith('turn/start', expect.anything()))
    turn({ threadId: 'thread-live' })
    await first.promise

    const second = adapter.run({
      runId: 'run-2', prompt: 'continue', cwd: '/repo', resume: 'thread-live', attachments: [], emit: () => {}
    })
    await vi.waitFor(() => expect(appServer.request).toHaveBeenCalledWith(
      'turn/start', expect.objectContaining({ threadId: 'thread-live' })
    ))
    turn({ threadId: 'thread-live' })
    await second.promise

    expect(turns()).toEqual([{ type: 'dangerFullAccess' }, { type: 'workspaceWrite' }])
  })

  // C4: the receipt is what the host decides a resume fallback on, so a refused resume has to put
  // the Provider's own words in it. The constructor placeholder reads as "nothing happened" and
  // would leave the fallback unreachable for every real failure.
  it('C4: a refused resume leaves the Provider reason on the receipt', async () => {
    appServer.onNotification.mockImplementation(() => () => {})
    appServer.request.mockImplementation(async (method: string) => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'thread/resume') throw new Error('no rollout found for thread thread-gone')
      throw new Error(`unexpected request: ${method}`)
    })
    const adapter = createCodexAdapter()
    const handle = adapter.run({
      runId: 'run-gone', prompt: 'continue', cwd: '/repo', resume: 'thread-gone', attachments: [],
      trackInputReceipt: true, emit: () => {}
    })
    await expect(handle.promise).rejects.toThrow('no rollout found')
    const receipt = handle.getInputReceipt?.()
    if (receipt?.status !== 'not_sent') throw new Error(`expected a not-sent receipt, got ${receipt?.status}`)
    expect(receipt.reason).toContain('no rollout found')
    const { decideResumeFallback } = await import('../conversation-resume-fallback')
    const { withResumeFailureCode } = await import('./provider-resume-failure')
    // Contract change: the words alone never decide anything, so a rewording cannot change behavior.
    expect(decideResumeFallback({
      providerId: 'codex', resumeSessionId: 'thread-gone', alreadyFallback: false, detail: receipt.reason
    }).fallback).toBe(false)
    // The settlement boundary turns those words into the fixed code, and that code does decide.
    expect(decideResumeFallback({
      providerId: 'codex', resumeSessionId: 'thread-gone', alreadyFallback: false,
      detail: withResumeFailureCode('codex', receipt.reason)
    }).fallback).toBe(true)
  })

  // C1: the loaded thread belongs to one process. A replaced process must resume the stored native
  // id once, otherwise the turn is sent to a thread the new process does not hold.
  it('C1: resumes the stored thread once after the process was replaced', async () => {
    let notify: ((method: string, params: unknown) => void) | undefined
    appServer.onNotification.mockImplementation((listener: (method: string, params: unknown) => void) => {
      notify = listener
      return () => {}
    })
    appServer.request.mockImplementation(async (method: string, params: unknown) => {
      if (method === 'account/read') return { account: { type: 'chatgpt' } }
      if (method === 'thread/start') return { thread: { id: 'thread-live' }, model: 'reported-model' }
      if (method === 'thread/resume') return { thread: { id: (params as { threadId: string }).threadId } }
      if (method === 'turn/start') return { turn: { id: 'turn-1' } }
      throw new Error(`unexpected request: ${method}`)
    })
    const adapter = createCodexAdapter()
    const first = adapter.run({ runId: 'run-1', prompt: 'start', cwd: '/repo', attachments: [], emit: () => {} })
    await vi.waitFor(() => expect(appServer.request).toHaveBeenCalledWith('turn/start', expect.anything()))
    notify?.('turn/completed', { threadId: 'thread-live', turn: { status: 'completed' } })
    await first.promise

    // The idle release ends the process; the stored native id is all the next turn has.
    await adapter.dispose?.()

    const second = adapter.run({
      runId: 'run-2', prompt: 'continue', cwd: '/repo', resume: 'thread-live', attachments: [], emit: () => {}
    })
    await vi.waitFor(() => expect(appServer.request).toHaveBeenCalledWith(
      'thread/resume', expect.objectContaining({ threadId: 'thread-live' })
    ))
    notify?.('turn/completed', { threadId: 'thread-live', turn: { status: 'completed' } })
    await second.promise
    await adapter.dispose?.()
  })
})