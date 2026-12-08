import { expect, it, vi } from 'vitest'
import {
  ProviderSessionHost,
  SESSION_BACKGROUND_HOLD_MS,
  SESSION_IDLE_NO_RESUME_MS,
  SESSION_IDLE_RESUMABLE_MS
} from './session-host'
import { environmentFingerprint, mcpFingerprint, providerSessionKey } from './session-key'

function fakeSessions() {
  const closed: string[] = []
  const counts: Record<string, number> = {}
  const open = async (name: string) => {
    counts[name] = (counts[name] ?? 0) + 1
    return {
      value: { name },
      sessionId: `native-${name}`,
      close: () => {
        closed.push(name)
      }
    }
  }
  return { open, closed, counts }
}

it('reuses the same session for a matching key and reports the native session id', async () => {
  const host = new ProviderSessionHost<{ name: string }>({ now: () => 1_000 })
  const { open, counts } = fakeSessions()
  const first = await host.acquire('k1', () => open('a'))
  expect(first).toMatchObject({ sessionId: 'native-a', reused: false })
  await host.settle('k1', { reusable: true })
  const second = await host.acquire('k1', () => open('a'))
  expect(second).toMatchObject({ sessionId: 'native-a', reused: true })
  expect(counts.a).toBe(1)
})

it('opens a new session when the key changed and releases the old one', async () => {
  const host = new ProviderSessionHost<{ name: string }>({ now: () => 1_000 })
  const { open, closed } = fakeSessions()
  await host.acquire('k1', () => open('a'))
  await host.settle('k1', { reusable: true })
  const next = await host.acquire('k2', () => open('b'))
  expect(next).toMatchObject({ sessionId: 'native-b', reused: false })
  await host.closeAll()
  expect(closed).toEqual(['a', 'b'])
})

// G4: the baseline has no global cap. A ninth live session must open, and no idle session may be
// evicted to make room for it.
it('G4: opens past eight live sessions instead of evicting the least recently used', async () => {
  const host = new ProviderSessionHost<{ name: string }>({ now: () => 1_000 })
  const { open, closed } = fakeSessions()
  for (let index = 0; index < 9; index += 1) {
    await host.acquire(`k${index}`, () => open(`s${index}`))
  }
  expect(host.size).toBe(9)
  expect(closed).toEqual([])
  await host.closeAll()
})

// G5: the host declares onBackgroundLost at the top level, so the option has to reach the registry.
// Dropped in the constructor rebuild, it left Antigravity's hook wired to nothing while the type
// said otherwise.
it('G5: forwards the top-level background-loss hook instead of dropping it', async () => {
  const lost: string[] = []
  const host = new ProviderSessionHost<{ name: string }>({
    now: () => 1_000,
    onBackgroundLost: (record) => { lost.push(`${record.key}:${record.taskIds.join(',')}`) }
  })
  await host.acquire('k1', async () => ({ value: { name: 'a' }, sessionId: 'native-a', close: () => {} }))
  host.noteBackgroundTasks('k1', ['t1'])
  await host.release('k1', 'idle')
  expect(lost).toEqual(['k1:t1'])
})

it('G4: keeps a session with background tasks for four hours from the last activity', async () => {
  vi.useFakeTimers()
  try {
    const released: string[] = []
    const host = new ProviderSessionHost<{ name: string }>({
      now: () => Date.now(),
      resumable: true,
      onReleased: (record) => {
        released.push(`${record.key}:${record.reason}`)
      }
    })
    const { closed } = fakeSessions()
    await host.acquire('k1', async () => ({
      value: { name: 'a' },
      sessionId: 'native-a',
      close: () => {
        closed.push('a')
      }
    }))
    await host.settle('k1', { reusable: true, keepForBackground: true })
    // Four hours from the task appearing, with no further activity yet: not expired.
    await vi.advanceTimersByTimeAsync(SESSION_BACKGROUND_HOLD_MS - 60_000)
    expect(closed).toEqual([])
    // Provider activity restarts the four-hour budget.
    host.noteBackgroundTasks('k1', ['task-1'])
    await vi.advanceTimersByTimeAsync(SESSION_BACKGROUND_HOLD_MS - 60_000)
    expect(closed).toEqual([])
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(closed).toEqual(['a'])
    expect(released).toEqual(['k1:background_expired'])
  } finally {
    vi.useRealTimers()
  }
})

// G4: work that ends with the process is never expired, because closing the session would kill it.
it('G4: never expires a session held by process-bound background work', async () => {
  vi.useFakeTimers()
  try {
    const host = new ProviderSessionHost<{ name: string }>({ now: () => Date.now() })
    const { closed } = fakeSessions()
    await host.acquire('k1', async () => ({
      value: { name: 'a' },
      sessionId: 'native-a',
      close: () => {
        closed.push('a')
      }
    }))
    await host.settle('k1', { reusable: true, keepForBackground: true })
    host.noteBackgroundTasks('k1', ['task-1'], { endsWithProcess: true })
    await vi.advanceTimersByTimeAsync(6 * 3_600_000)
    expect(closed).toEqual([])
    expect(host.size).toBe(1)
    await host.closeAll()
  } finally {
    vi.useRealTimers()
  }
})

it('G4: releases an idle session after two minutes when it can resume', async () => {
  vi.useFakeTimers()
  try {
    const host = new ProviderSessionHost<{ name: string }>({ now: () => Date.now(), resumable: true })
    const { closed } = fakeSessions()
    await host.acquire('k1', async () => ({
      value: { name: 'a' },
      sessionId: 'native-a',
      close: () => {
        closed.push('a')
      }
    }))
    await host.settle('k1', { reusable: true })
    await vi.advanceTimersByTimeAsync(SESSION_IDLE_RESUMABLE_MS - 1_000)
    expect(closed).toEqual([])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(closed).toEqual(['a'])
    expect(host.size).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

it('G4: keeps a session that cannot resume for thirty minutes', async () => {
  vi.useFakeTimers()
  try {
    const host = new ProviderSessionHost<{ name: string }>({ now: () => Date.now(), resumable: false })
    const { closed } = fakeSessions()
    await host.acquire('k1', async () => ({
      value: { name: 'a' },
      sessionId: 'native-a',
      close: () => {
        closed.push('a')
      }
    }))
    await host.settle('k1', { reusable: true })
    await vi.advanceTimersByTimeAsync(SESSION_IDLE_RESUMABLE_MS + 1_000)
    expect(closed).toEqual([])
    await vi.advanceTimersByTimeAsync(SESSION_IDLE_NO_RESUME_MS)
    expect(closed).toEqual(['a'])
  } finally {
    vi.useRealTimers()
  }
})

// G1: a release derived from an open this key already replaced must not stop the successor.
it('G1: ignores a release that names an older generation', async () => {
  const host = new ProviderSessionHost<{ name: string }>({ now: () => 1_000 })
  const { open, closed } = fakeSessions()
  const first = await host.acquire('k1', () => open('a'))
  await host.settle('k1', { reusable: true })
  await host.release('k1', 'idle', first.generation)
  expect(closed).toEqual(['a'])
  const second = await host.acquire('k1', () => open('b'))
  expect(second.generation).toBeGreaterThan(first.generation)
  await host.settle('k1', { reusable: true })
  await host.release('k1', 'idle', first.generation)
  expect(closed).toEqual(['a'])
  expect(await host.acquire('k1', () => open('c'))).toMatchObject({ sessionId: 'native-b', reused: true })
  await host.closeAll()
})

it('G1: reports the generation of every open, native id and release', async () => {
  const opened: number[] = []
  const natives: Array<string> = []
  const released: number[] = []
  const host = new ProviderSessionHost<{ name: string }>({
    now: () => 1_000,
    provider: 'pi',
    onOpened: (record) => opened.push(record.generation),
    onNativeSessionId: (record) => natives.push(`${record.generation}:${record.nativeSessionId}`),
    onReleased: (record) => released.push(record.generation)
  })
  const { open } = fakeSessions()
  const first = await host.acquire('k1', () => open('a'))
  host.noteNativeSessionId('k1', 'native-a')
  await host.release('k1', 'idle', first.generation)
  const second = await host.acquire('k1', () => open('b'))
  host.noteNativeSessionId('k1', 'native-b')
  await host.closeAll()
  expect(opened).toEqual([first.generation, second.generation])
  expect(natives).toEqual([`${first.generation}:native-a`, `${second.generation}:native-b`])
  expect(released).toEqual([first.generation, second.generation])
})

// R4: two conversations can want the same key at the same time. The host must never close the live
// process to make room, because the first conversation is still running on it.
it('R4: a concurrent acquire for a busy key never closes the live session', async () => {
  const host = new ProviderSessionHost<{ name: string }>({ now: () => 1_000 })
  const { open, closed, counts } = fakeSessions()
  const first = await host.acquire('k1', () => open('a'))
  expect(first.reused).toBe(false)

  const secondPromise = host.acquire('k1', () => open('b'))
  expect(closed).toEqual([])
  await host.settle('k1', { reusable: true })
  const second = await secondPromise
  expect(second).toMatchObject({ sessionId: 'native-a', reused: true })
  expect(counts.b).toBeUndefined()
  expect(closed).toEqual([])
  await host.closeAll()
})

it('derives a stable key that changes with every identity part', () => {
  const base = {
    sessionBinding: 's1',
    continuationKey: 'agy:home',
    mcpFingerprint: 'm1',
    permissionMode: 'default',
    environmentFingerprint: 'e1'
  }
  expect(providerSessionKey(base)).toBe(providerSessionKey({ ...base }))
  expect(providerSessionKey(base)).toMatch(/^psession:[0-9a-f]{64}$/)
  for (const part of ['sessionBinding', 'continuationKey', 'mcpFingerprint', 'permissionMode', 'environmentFingerprint'] as const) {
    expect(providerSessionKey({ ...base, [part]: 'changed' })).not.toBe(providerSessionKey(base))
  }
})

it('fingerprints MCP servers and the launch environment without leaking values', () => {
  const servers = {
    zed: { type: 'http', url: 'http://127.0.0.1:1/mcp' },
    alpha: { type: 'stdio', command: '/bin/x', args: ['--flag'] }
  }
  expect(mcpFingerprint(servers)).toBe(mcpFingerprint({ alpha: servers.alpha, zed: servers.zed }))
  expect(mcpFingerprint(servers)).not.toBe(mcpFingerprint({ ...servers, alpha: { ...servers.alpha, args: ['--other'] } }))
  expect(environmentFingerprint({ PATH: '/usr/bin', HOME: '/tmp' })).toBe(
    environmentFingerprint({ HOME: '/tmp', PATH: '/usr/bin' })
  )
  expect(environmentFingerprint({ PATH: '/usr/bin' })).not.toContain('/usr/bin')
})

it('reuses a session through the alias derived from the native id it just opened', async () => {
  const host = new ProviderSessionHost<{ name: string }>({ now: () => 1_000 })
  const { open, counts } = fakeSessions()
  const first = await host.acquire('fresh-key', () => open('a'))
  expect(host.alias('fresh-key', 'resumed-key')).toBe(true)
  await host.settle('fresh-key', { reusable: true })
  const second = await host.acquire('resumed-key', () => open('a2'))
  expect(second).toMatchObject({ sessionId: 'native-a', reused: true })
  expect(counts.a2).toBeUndefined()
  await host.release('resumed-key', 'idle')
  expect(host.size).toBe(0)
  expect(first.sessionId).toBe('native-a')
})

// G4: an idle thread is unbound from a process that outlives it, so the shared session no longer
// holds a key whose turn already ended. The primary key still reuses the process.
it('G4: unbinds an idle alias while background work keeps the process', async () => {
  vi.useFakeTimers()
  try {
    const host = new ProviderSessionHost<{ name: string }>({ now: () => Date.now() })
    const { open, counts } = fakeSessions()
    await host.acquire('fresh', () => open('a'))
    host.alias('fresh', 'native-a')
    host.noteBackgroundTasks('fresh', ['task-1'], { endsWithProcess: true })
    await host.settle('fresh', { reusable: true })
    await vi.advanceTimersByTimeAsync(SESSION_IDLE_RESUMABLE_MS)
    // The alias turn re-opens instead of attaching to the shared process again.
    const resumed = await host.acquire('native-a', () => open('b'))
    expect(resumed).toMatchObject({ sessionId: 'native-b', reused: false })
    expect(counts).toEqual({ a: 1, b: 1 })
    await host.settle('native-a', { reusable: true })
    expect(await host.acquire('fresh', () => open('c'))).toMatchObject({ sessionId: 'native-a', reused: true })
    await host.closeAll()
  } finally {
    vi.useRealTimers()
  }
})

it('G4: re-checks a shared alias waiter when the fresh owner settles', async () => {
  const host = new ProviderSessionHost<{ name: string }>()
  const { open, counts } = fakeSessions()
  await host.acquire('fresh', () => open('shared'))
  host.alias('fresh', 'native')
  const resumed = host.acquire('native', () => open('unexpected'))
  await host.settle('fresh', { reusable: true })
  const completed = vi.fn()
  void resumed.then(completed)
  await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(expect.objectContaining({ reused: true })), { timeout: 150 })
  expect(counts).toEqual({ shared: 1 })
  await host.closeAll()
})

it('reserves one cold open for concurrent acquires of the same key', async () => {
  const host = new ProviderSessionHost<{ name: string }>()
  const { open, counts, closed } = fakeSessions()
  const first = host.acquire('cold', () => open('first'))
  const second = host.acquire('cold', () => open('second'))
  await first
  await host.settle('cold', { reusable: true })
  expect(await second).toMatchObject({ reused: true, sessionId: 'native-first' })
  expect(counts).toEqual({ first: 1 })
  await host.closeAll()
  expect(closed).toEqual(['first'])
})

it('cancels a waiter without settling or closing the active turn', async () => {
  const host = new ProviderSessionHost<{ name: string }>()
  const { open, closed } = fakeSessions()
  await host.acquire('key', () => open('active'))
  const abort = new AbortController()
  const waiting = host.acquire('key', () => open('unexpected'), undefined, abort.signal)
  abort.abort()
  await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
  expect(closed).toEqual([])
  await host.settle('key', { reusable: true })
  expect(await host.acquire('key', () => open('unexpected'))).toMatchObject({ reused: true })
  await host.closeAll()
})