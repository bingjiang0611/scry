import { describe, expect, it, vi } from 'vitest'
import type { Query } from '@qoder-ai/qoder-agent-sdk'
import {
  createQoderSessionPool, qoderIdleWindowMs, type QoderOpenedSession, type QoderSessionOpener
} from './qoder-session-pool'

/** A fake SDK query that stays open until the pool closes it, so reuse is observable. */
function fakeSdk() {
  const queue: Record<string, unknown>[] = []
  let wake: (() => void) | undefined
  let done = false
  const close = vi.fn(async () => { done = true; wake?.(); wake = undefined })
  const query = {
    close,
    interrupt: vi.fn(async () => undefined),
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = queue.shift()
        if (next) { yield next; continue }
        if (done) return
        await new Promise<void>((resolve) => { wake = resolve })
      }
    }
  }
  return { query: query as unknown as Query, close, push: (m: Record<string, unknown>) => { queue.push(m); wake?.(); wake = undefined } }
}

function fakePool(overrides: { idleMs?: number } = {}) {
  const idleMs = overrides.idleMs ?? 60_000
  const opened: { key: string; sdk: ReturnType<typeof fakeSdk> }[] = []
  const disposed: string[] = []
  const released: { key: string; reason: string }[] = []
  const native: { key: string; id: string }[] = []
  const lost: { key: string; taskIds: string[]; reason: string }[] = []
  const pool = createQoderSessionPool({
    provider: 'qoder_cli',
    idleMs,
    observer: {
      onReleased: (key, reason) => { released.push({ key, reason }) },
      onNativeSessionId: (key, id) => { native.push({ key, id }) },
      onBackgroundLost: (record) => { lost.push({ key: record.key, taskIds: record.taskIds, reason: record.reason }) }
    }
  })
  const opener = (key: string): QoderSessionOpener => (): QoderOpenedSession => {
    const sdk = fakeSdk()
    opened.push({ key, sdk })
    return { query: sdk.query, dispose: () => { disposed.push(key) } }
  }
  return { pool, opened, disposed, released, native, lost, opener }
}

describe('Qoder kept-session pool', () => {
  // G5: the watcher that would report these children lives in the kept process. Releasing it must
  // name them, otherwise the conversation waits for a report that can never arrive.
  it('reports the children a released session still owed', async () => {
    const fake = fakePool()
    const lease = await fake.pool.acquire('k1', fake.opener('k1'))
    lease.noteBackgroundTasks(['task-a', 'task-b'])
    await lease.release()
    await fake.pool.disposeAll()
    expect(fake.lost).toEqual([{ key: 'k1', taskIds: ['task-a', 'task-b'], reason: 'shutdown' }])
  })

  it('reports nothing once the children were answered', async () => {
    const fake = fakePool()
    const lease = await fake.pool.acquire('k1', fake.opener('k1'))
    lease.noteBackgroundTasks(['task-a'])
    lease.noteBackgroundTasks([])
    await lease.release()
    await fake.pool.disposeAll()
    expect(fake.lost).toEqual([])
  })

  it('reuses one session for a repeated key and opens it once', async () => {
    const fake = fakePool()
    const first = await fake.pool.acquire('k1', fake.opener('k1'))
    await first.release()
    const second = await fake.pool.acquire('k1', fake.opener('k1'))
    expect(second.query).toBe(first.query)
    expect(fake.opened).toHaveLength(1)
    expect(fake.pool.keys()).toEqual(['k1'])
  })

  it('opens a separate session when the key differs, because the key carries the turn options', async () => {
    const fake = fakePool()
    await (await fake.pool.acquire('k1', fake.opener('k1'))).release()
    await (await fake.pool.acquire('k2', fake.opener('k2'))).release()
    expect(fake.opened.map((entry) => entry.key)).toEqual(['k1', 'k2'])
  })

  it('releases an idle session with the shared reason and disposes its per-session state', async () => {
    vi.useFakeTimers()
    try {
      const fake = fakePool({ idleMs: 1_000 })
      await (await fake.pool.acquire('k1', fake.opener('k1'))).release()
      await vi.advanceTimersByTimeAsync(1_000)
      expect(fake.released).toEqual([{ key: 'k1', reason: 'idle' }])
      expect(fake.disposed).toEqual(['k1'])
      expect(fake.opened[0].sdk.close).toHaveBeenCalledOnce()
      expect(fake.pool.keys()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  // G4: Qoder can resume by native id, so its idle window is the two-minute one. Reading the table
  // under a provider id the table does not declare silently gave it the thirty-minute window.
  it('releases after the resumable idle window, not the no-resume one', async () => {
    vi.useFakeTimers()
    try {
      expect(qoderIdleWindowMs({})).toBe(2 * 60_000)
      const fake = fakePool({ idleMs: qoderIdleWindowMs({}) })
      await (await fake.pool.acquire('k1', fake.opener('k1'))).release()
      await vi.advanceTimersByTimeAsync(2 * 60_000)
      expect(fake.released).toEqual([{ key: 'k1', reason: 'idle' }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports the native session for the key so the host can bind it', async () => {
    const fake = fakePool()
    const lease = await fake.pool.acquire('k1', fake.opener('k1'))
    lease.recordNativeSession('native-1')
    expect(fake.native).toEqual([{ key: 'k1', id: 'native-1' }])
  })

  it('never evicts a session that is still serving a turn', async () => {
    const fake = fakePool()
    const busy = await fake.pool.acquire('busy', fake.opener('busy'))
    const turn = busy.beginTurn()
    const parked = turn[Symbol.asyncIterator]().next()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await (await fake.pool.acquire('new', fake.opener('new'))).release()
    expect(fake.pool.keys()).toContain('busy')
    expect(fake.disposed).not.toContain('busy')
    turn.end()
    await parked
    await busy.release()
    await fake.pool.disposeAll()
  })

  it('disposes every session on shutdown and reports the reason', async () => {
    const fake = fakePool()
    await (await fake.pool.acquire('k1', fake.opener('k1'))).release()
    await (await fake.pool.acquire('k2', fake.opener('k2'))).release()
    await fake.pool.disposeAll()
    expect(fake.released.map((entry) => entry.reason)).toEqual(['shutdown', 'shutdown'])
    expect(fake.disposed.sort()).toEqual(['k1', 'k2'])
    expect(fake.pool.keys()).toEqual([])
  })

  // R12: a crashed process cannot serve the next turn.
  it('opens a fresh session after the previous one died', async () => {
    const fake = fakePool()
    const dead = await fake.pool.acquire('k1', fake.opener('k1'))
    await dead.release({ dead: true })
    const next = await fake.pool.acquire('k1', fake.opener('k1'))
    expect(fake.opened).toHaveLength(2)
    expect(next.query).not.toBe(dead.query)
    expect(fake.released.map((row) => row.reason)).toEqual(['error'])
  })

  it('does not reuse a session that reported the process gone', async () => {
    const fake = fakePool()
    const first = await fake.pool.acquire('k1', fake.opener('k1'))
    first.markExited()
    await first.release()
    const second = await fake.pool.acquire('k1', fake.opener('k1'))
    expect(fake.opened).toHaveLength(2)
    expect(second.query).not.toBe(first.query)
  })

  // R4: the second turn of a busy key waits for the running one instead of opening a second process
  // under the same key, which the SDK cannot serve.
  it('waits for a busy key instead of opening a second process', async () => {
    const fake = fakePool()
    const busy = await fake.pool.acquire('k1', fake.opener('k1'))
    const waiting = fake.pool.acquire('k1', fake.opener('k1'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(fake.opened).toHaveLength(1)
    await busy.release()
    const second = await waiting
    expect(second.query).toBe(busy.query)
    expect(fake.opened).toHaveLength(1)
    await second.release()
  })
})