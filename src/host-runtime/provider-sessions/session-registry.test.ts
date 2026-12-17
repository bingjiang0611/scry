import { expect, it, vi } from 'vitest'
import {
  ProviderSessionRegistry,
  SESSION_BACKGROUND_HOLD_MS,
  SESSION_IDLE_NO_RESUME_MS,
  SESSION_IDLE_RESUMABLE_MS
} from './session-registry'

function fakeSession() {
  const closed: string[] = []
  const opened = (name: string) => ({
    value: { name },
    sessionId: `native-${name}`,
    close: () => {
      closed.push(name)
    }
  })
  return { opened, closed }
}

/**
 * C1: the pools that keep a process are synchronous, so they use the registry directly. These cases
 * pin the facts the async host tests do not reach: a re-begin is the same generation, the records
 * name the session id the pool reported, and the release guard is the registry's own.
 */
it('C1: beginning a live session again keeps its generation and records one open', () => {
  const sessions: string[] = []
  const registry = new ProviderSessionRegistry<{ name: string }>({
    provider: 'codex',
    now: () => 1_000,
    lifecycle: {
      onOpened: (record) => sessions.push(`open:${record.key}:${record.sessionId}:${record.generation}`),
      onReleased: (record) => sessions.push(`release:${record.key}:${record.reason}:${record.generation}`)
    }
  })
  const { opened } = fakeSession()
  const entry = registry.adopt('k1', opened('a'))
  registry.begin(entry)
  registry.begin(entry)
  expect(sessions).toEqual(['open:k1:native-a:1'])
  registry.noteNativeSessionId(entry, 'thread-9')
  expect(entry.generation).toBe(1)
})

// G5: a release record is what the daemon resolves the owning conversation from, and both the
// Provider name and the native session id are part of that key. A pool opens with its own key and
// learns the native id later, so the registry has to adopt it onto the entry.
it('G5: a release names the Provider and the native session id it reported', async () => {
  const released: Array<{ provider: string; sessionId: string }> = []
  const registry = new ProviderSessionRegistry<{ name: string }>({
    provider: 'qoder',
    now: () => 1_000,
    lifecycle: {
      onReleased: (record) => { released.push({ provider: record.provider, sessionId: record.sessionId }) }
    }
  })
  const { opened } = fakeSession()
  const entry = registry.adopt('qoder:native:abc', opened('a'))
  registry.noteNativeSessionId(entry, 'native-q')
  await registry.release(entry.key, 'idle', entry.generation)
  expect(released).toEqual([{ provider: 'qoder', sessionId: 'native-q' }])
})

it('C1: the release guard reads the generation the entry was opened with', async () => {
  const { opened, closed } = fakeSession()
  const registry = new ProviderSessionRegistry<{ name: string }>({ provider: 'qoder_cli', now: () => 1_000 })
  const first = registry.adopt('k1', opened('a'))
  await registry.release('k1', 'idle', first.generation)
  const second = registry.adopt('k1', opened('b'))
  await registry.release('k1', 'idle', first.generation)
  expect(closed).toEqual(['a'])
  expect(registry.get('k1')).toBe(second)
})

// G4: the short window belongs to a session that can resume; one that never reported a native id
// cannot, so it keeps the long window instead of losing the conversation.
it('G4: a session that cannot resume keeps the thirty-minute window', async () => {
  vi.useFakeTimers()
  try {
    const { opened, closed } = fakeSession()
    const registry = new ProviderSessionRegistry<{ name: string }>({
      provider: 'pi',
      resumable: false,
      now: () => Date.now()
    })
    const entry = registry.adopt('k1', opened('a'))
    await registry.settle(entry, { reusable: true })
    await vi.advanceTimersByTimeAsync(SESSION_IDLE_RESUMABLE_MS + 1_000)
    expect(closed).toEqual([])
    await vi.advanceTimersByTimeAsync(SESSION_IDLE_NO_RESUME_MS)
    expect(closed).toEqual(['a'])
  } finally {
    vi.useRealTimers()
  }
})

// G4: process-bound background work never expires, and an idle alias is unbound while it holds the
// process so the shared session stops reporting a thread whose turn already ended.
it('G4: keeps process-bound work and unbinds the idle alias', async () => {
  vi.useFakeTimers()
  try {
    const registry = new ProviderSessionRegistry<{ name: string }>({ provider: 'qoder_cli', now: () => Date.now() })
    const { opened } = fakeSession()
    const entry = registry.adopt('fresh', opened('a'))
    registry.alias('fresh', 'native-a')
    registry.noteBackgroundTasks(entry, ['task-1'], { endsWithProcess: true })
    await registry.settle(entry, { reusable: true })
    await vi.advanceTimersByTimeAsync(SESSION_IDLE_RESUMABLE_MS)
    expect(registry.get('native-a')).toBeUndefined()
    expect(registry.get('fresh')).toBe(entry)
    await vi.advanceTimersByTimeAsync(SESSION_BACKGROUND_HOLD_MS)
    expect(registry.get('fresh')).toBe(entry)
    await registry.closeAll()
  } finally {
    vi.useRealTimers()
  }
})

// G5: the release record names the tasks the session still owed, so a daemon can tell the owning
// conversation instead of letting it wait for a report that will never come.
it('G5: a release names the background tasks the session still owed', async () => {
  const lost: { reason: string; taskIds: string[]; sessionId: string }[] = []
  const registry = new ProviderSessionRegistry<{ name: string }>({
    provider: 'qoder_cli',
    now: () => 1_000,
    lifecycle: { onBackgroundLost: (record) => lost.push({ reason: record.reason, taskIds: record.taskIds, sessionId: record.sessionId }) }
  })
  const { opened } = fakeSession()
  const entry = registry.adopt('k1', opened('a'))
  registry.noteBackgroundTasks(entry, ['task-a', 'task-b'], { endsWithProcess: true })
  await registry.release('k1', 'idle', entry.generation)
  expect(lost).toEqual([{ reason: 'idle', taskIds: ['task-a', 'task-b'], sessionId: 'native-a' }])
})

it('G5: a session that owed nothing reports no loss', async () => {
  const lost: unknown[] = []
  const registry = new ProviderSessionRegistry<{ name: string }>({
    provider: 'pi',
    now: () => 1_000,
    lifecycle: { onBackgroundLost: (record) => lost.push(record) }
  })
  const { opened } = fakeSession()
  const entry = registry.adopt('k1', opened('a'))
  registry.noteBackgroundTasks(entry, ['task-a'])
  registry.noteBackgroundTasks(entry, [])
  await registry.release('k1', 'shutdown', entry.generation)
  expect(lost).toEqual([])
})

// R1/batch 2: idle expiry may ask the Provider's in-process liveness registry before closing.
// Only a verified `idle` releases; `active`, `unknown` and activity during the probe keep it.
it('probes the Provider before an idle release and honours every answer', async () => {
  vi.useFakeTimers()
  const closed: string[] = []
  let decision: 'active' | 'idle' | 'unknown' | 'disabled' = 'active'
  const registry = new ProviderSessionRegistry<{ name: string }>({
    provider: 'pi', resumableIdleMs: 1_000, noResumeIdleMs: 1_000,
    idleConfirm: async () => decision
  })
  const entry = registry.adopt('k1', {
    value: { name: 'a' }, sessionId: 'native-a', close: () => { closed.push('a') }
  })
  await registry.settle(entry, { reusable: true })
  await vi.advanceTimersByTimeAsync(1_000)
  expect(closed).toEqual([])

  decision = 'unknown'
  await vi.advanceTimersByTimeAsync(1_000)
  expect(closed).toEqual([])
  // Unknown retries after one minute instead of expiring or hammering.
  await vi.advanceTimersByTimeAsync(60_000)
  expect(closed).toEqual([])

  decision = 'idle'
  // The unknown retry was armed for one minute; the next probe may release.
  await vi.advanceTimersByTimeAsync(60_000)
  expect(closed).toEqual(['a'])
  vi.useRealTimers()
})

it('discards an idle answer when a turn began while the probe was in flight', async () => {
  vi.useFakeTimers()
  const closed: string[] = []
  let resolveProbe!: (value: 'idle') => void
  const registry = new ProviderSessionRegistry<{ name: string }>({
    provider: 'pi', resumableIdleMs: 1_000, noResumeIdleMs: 1_000,
    idleConfirm: () => new Promise((resolve) => { resolveProbe = resolve })
  })
  const entry = registry.adopt('k1', {
    value: { name: 'a' }, sessionId: 'native-a', close: () => { closed.push('a') }
  })
  await registry.settle(entry, { reusable: true })
  await vi.advanceTimersByTimeAsync(1_000)
  registry.begin(entry)
  resolveProbe('idle')
  await vi.advanceTimersByTimeAsync(0)
  expect(closed).toEqual([])
  vi.useRealTimers()
})

it('never disables idle expiry but keeps explicit release working', async () => {
  vi.useFakeTimers()
  const closed: string[] = []
  const registry = new ProviderSessionRegistry<{ name: string }>({
    provider: 'pi', resumableIdleMs: Number.POSITIVE_INFINITY, noResumeIdleMs: Number.POSITIVE_INFINITY
  })
  const entry = registry.adopt('k1', {
    value: { name: 'a' }, sessionId: 'native-a', close: () => { closed.push('a') }
  })
  await registry.settle(entry, { reusable: true })
  await vi.advanceTimersByTimeAsync(24 * 3_600_000)
  expect(closed).toEqual([])
  await registry.release('k1', 'shutdown', entry.generation)
  expect(closed).toEqual(['a'])
  vi.useRealTimers()
})

it('reports orchestrationKey on release unless another live session still holds the same key', async () => {
  const released: Array<{ key: string; orchestrationKey?: string }> = []
  const registry = new ProviderSessionRegistry<{ name: string }>({
    provider: 'qoder',
    now: () => 1_000,
    lifecycle: {
      onReleased: (record) => released.push({
        key: record.key,
        ...(record.orchestrationKey ? { orchestrationKey: record.orchestrationKey } : {})
      })
    }
  })
  const sharedKey = () => 'psession:shared'
  const first = registry.adopt('k1', { value: { name: 'a' }, sessionId: 'a', close: () => {}, orchestrationReleaseKey: sharedKey })
  const second = registry.adopt('k2', { value: { name: 'b' }, sessionId: 'b', close: () => {}, orchestrationReleaseKey: sharedKey })

  await registry.release('k1', 'idle', first.generation)
  expect(released).toEqual([{ key: 'k1' }])

  await registry.release('k2', 'idle', second.generation)
  expect(released).toEqual([
    { key: 'k1' },
    { key: 'k2', orchestrationKey: 'psession:shared' }
  ])
})
