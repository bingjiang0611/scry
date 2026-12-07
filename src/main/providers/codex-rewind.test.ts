import { describe, expect, it } from 'vitest'
import { rewindCodexThread } from './codex-rewind'

/**
 * G6: Codex's own conversation is what the next prompt is answered from, so 倒回对话 has to revert the
 * thread, not only the App's list. These tests pin the wire sequence: resume a thread this process has
 * not opened, find the kept turn by walking backwards, and revert from the oldest turn above it.
 */

interface Call {
  method: string
  params: Record<string, unknown>
}

function clientOf(
  handler: (method: string, params: Record<string, unknown>, call: number) => unknown,
  options: { loaded?: boolean; historyMode?: string; turns?: string[] } = {}
): { client: { request: <T>(method: string, params: Record<string, unknown>) => Promise<T> }; calls: Call[] } {
  const calls: Call[] = []
  let loaded = options.loaded ?? true
  const turns = options.turns ?? ['t-3', 't-2', 't-1']
  return {
    calls,
    client: {
      async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
        calls.push({ method, params })
        const answered = handler(method, params, calls.length)
        if (answered !== undefined) return answered as T
        if (method === 'thread/read') {
          return {
            thread: {
              historyMode: options.historyMode ?? 'paginated',
              status: { type: loaded ? 'idle' : 'notLoaded' }
            }
          } as T
        }
        if (method === 'thread/resume') {
          loaded = true
          return { thread: { id: params.threadId } } as T
        }
        if (method === 'thread/turns/list') {
          const start = typeof params.cursor === 'string' ? Number(params.cursor) : 0
          const page = turns.slice(start, start + 100)
          const next = start + 100 < turns.length ? String(start + 100) : null
          return { data: page.map((id) => ({ id })), nextCursor: next } as T
        }
        if (method === 'thread/revert') return {} as T
        throw new Error(`unexpected method ${method}`)
      }
    }
  }
}

describe('G6: Codex native rewind', () => {
  it('resumes a thread this process has not loaded before reverting it', async () => {
    const { client, calls } = clientOf(() => undefined, { loaded: false })
    const outcome = await rewindCodexThread(client, { threadId: 'thread-1', keptNativeTurnId: 't-2', discardedTurns: 1 })
    expect(outcome).toEqual({ status: 'rewound' })
    expect(calls.map((call) => call.method)).toEqual(['thread/read', 'thread/resume', 'thread/read', 'thread/turns/list', 'thread/revert'])
    expect(calls[1].method).toBe('thread/resume')
    expect(calls[1].params).toMatchObject({ threadId: 'thread-1', excludeTurns: true })
    // The oldest turn above the kept one is what `thread/revert` names: it takes everything from there.
    expect(calls[4].params).toMatchObject({ threadId: 'thread-1', beforeTurnId: 't-3' })
  })

  it('reverts nothing when the kept turn is already the newest', async () => {
    const { client, calls } = clientOf(() => undefined, { turns: ['t-2', 't-1'] })
    const outcome = await rewindCodexThread(client, { threadId: 'thread-1', keptNativeTurnId: 't-2', discardedTurns: 1 })
    expect(outcome).toEqual({ status: 'already' })
    expect(calls.some((call) => call.method === 'thread/revert')).toBe(false)
  })

  it('counts back from the newest turn when nothing is kept', async () => {
    const { client, calls } = clientOf(() => undefined)
    const outcome = await rewindCodexThread(client, { threadId: 'thread-1', discardedTurns: 2 })
    expect(outcome).toEqual({ status: 'rewound' })
    expect(calls.at(-1)?.params).toMatchObject({ beforeTurnId: 't-2' })
  })

  it('refuses to count when the thread has fewer turns than the App discarded', async () => {
    // The App discarded three turns, the thread only holds two: reverting "whatever is there" would
    // report a rewind the Provider never performed, and the App would hide turns it still answers from.
    const { client, calls } = clientOf(() => undefined, { turns: ['t-2', 't-1'] })
    await expect(rewindCodexThread(client, { threadId: 'thread-1', discardedTurns: 3 })).rejects.toThrow('只有 2 轮')
    expect(calls.some((call) => call.method === 'thread/revert')).toBe(false)
  })

  it('refuses a legacy thread instead of leaving half a conversation behind', async () => {
    const { client, calls } = clientOf(() => undefined, { historyMode: 'legacy' })
    const outcome = await rewindCodexThread(client, { threadId: 'thread-1', keptNativeTurnId: 't-2', discardedTurns: 1 })
    expect(outcome).toEqual({ status: 'unsupported', reason: 'codex_legacy_history' })
    expect(calls.some((call) => call.method === 'thread/revert')).toBe(false)
  })

  it('refuses when the kept turn is not in the thread at all', async () => {
    const { client, calls } = clientOf(() => undefined, { turns: ['t-2', 't-1'] })
    await expect(rewindCodexThread(client, { threadId: 'thread-1', keptNativeTurnId: 't-9', discardedTurns: 1 }))
      .rejects.toThrow('找不到保留的轮次')
    // Reverting a count here would remove turns nobody named.
    expect(calls.some((call) => call.method === 'thread/revert')).toBe(false)
  })
})