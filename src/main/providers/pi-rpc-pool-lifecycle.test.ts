import { describe, expect, it, vi } from 'vitest'
import { RotomRpcPool } from './pi-rpc'

// C1: a kept Pi process is a session the host records. The pool already reused by key, released on
// idle and evicted oldest-first; those moments must be observable so a release reason can be read
// back instead of inferred from a log line.

const profile = { id: 'p1', executable: '/bin/pi' } as never

function fakeRpc(close = vi.fn(async () => {})) {
  return { reusable: () => true, close } as never
}

describe('Pi RPC pool lifecycle observation', () => {
  it('reports a kept process and its idle release', async () => {
    vi.useFakeTimers()
    try {
      const released: Array<{ sessionId: string; reason: string }> = []
      const pool = new RotomRpcPool({ idleMs: 15 * 60_000, onReleased: (sessionId, reason) => released.push({ sessionId, reason }) })
      pool.keep(profile, '/w', 'sess-1', fakeRpc(), {})
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 1)
      expect(released).toEqual([{ sessionId: 'sess-1', reason: 'idle' }])
    } finally { vi.useRealTimers() }
  })

  it('reports a replacement and a shutdown release', async () => {
    const released: Array<{ sessionId: string; reason: string }> = []
    const pool = new RotomRpcPool({ onReleased: (sessionId, reason) => released.push({ sessionId, reason }) })
    pool.keep(profile, '/w', 'sess-1', fakeRpc(), {})
    pool.keep(profile, '/w', 'sess-1', fakeRpc(), {})
    expect(released).toEqual([{ sessionId: 'sess-1', reason: 'replaced' }])
    await pool.dispose()
    expect(released.at(-1)).toEqual({ sessionId: 'sess-1', reason: 'shutdown' })
  })
})

describe('Pi RPC pool reports a session once', () => {
  it('reports one open for the same process kept again, and one per replacement', async () => {
    const opened: string[] = []
    const pool = new RotomRpcPool({ onOpened: (sessionId) => opened.push(sessionId) })
    const same = fakeRpc()
    pool.keep(profile, '/w', 'sess-1', same, {})
    pool.keep(profile, '/w', 'sess-1', same, {})
    expect(opened).toEqual(['sess-1'])
    // A different process under the same key is a new session, so it is reported as one.
    pool.keep(profile, '/w', 'sess-1', fakeRpc(), {})
    expect(opened).toEqual(['sess-1', 'sess-1'])
    await pool.dispose()
  })

  it('forwards the live orchestration key on idle release and preserves it when replaced by a successor sharing that key', async () => {
    vi.useFakeTimers()
    try {
      const released: Array<{ sessionId: string; reason: string; orchestrationKey?: string }> = []
      const pool = new RotomRpcPool({
        idleMs: 15 * 60_000,
        onReleased: (sessionId, reason, _generation, orchestrationKey) =>
          released.push({ sessionId, reason, ...(orchestrationKey ? { orchestrationKey } : {}) })
      })
      let currentKey = 'pi\u0000p1\u0000/w\u0000provisional'
      const releaseKey = () => currentKey
      pool.keep(profile, '/w', 'sess-1', fakeRpc(), {}, undefined, 'none', releaseKey)
      // Adoption updates the key before release; replacement with the same credential must not revoke it.
      currentKey = 'pi\u0000p1\u0000/w\u0000sess-1'
      pool.keep(profile, '/w', 'sess-1', fakeRpc(), {}, undefined, 'none', releaseKey)
      expect(released).toEqual([{ sessionId: 'sess-1', reason: 'replaced' }])
      // Once the live successor itself goes idle, the adopted key is reported so the daemon revokes it.
      await vi.advanceTimersByTimeAsync(15 * 60_000 + 1)
      expect(released).toEqual([
        { sessionId: 'sess-1', reason: 'replaced' },
        { sessionId: 'sess-1', reason: 'idle', orchestrationKey: 'pi\u0000p1\u0000/w\u0000sess-1' }
      ])
    } finally { vi.useRealTimers() }
  })
})
