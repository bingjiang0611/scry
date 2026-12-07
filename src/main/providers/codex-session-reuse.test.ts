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