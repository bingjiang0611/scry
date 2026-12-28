import { expect, it, vi } from 'vitest'
import type { PiAgentProfile } from '../pi-agent-profiles'
import { RotomRpcPool } from './pi-rpc'

const profile: PiAgentProfile = { id: 'rotom', label: 'Rotom', executable: '/usr/local/bin/rotom' }
const env = { PATH: '/usr/bin' }

function fakeRpc(name: string) {
  const closed: string[] = []
  return {
    closed,
    rpc: {
      reusable: () => true,
      close: async () => {
        closed.push(name)
      }
    }
  }
}

// G4: the baseline dropped the global session cap, so keeping a third idle process must not cost
// the first one.
it('G4: Pi keeps every idle process instead of evicting the oldest', async () => {
  const pool = new RotomRpcPool()
  const a = fakeRpc('a')
  const b = fakeRpc('b')
  const c = fakeRpc('c')
  pool.keep(profile, '/w', 's1', a.rpc as never, env)
  pool.keep(profile, '/w', 's2', b.rpc as never, env)
  pool.keep(profile, '/w', 's3', c.rpc as never, env)
  expect(pool.size).toBe(3)
  expect(a.closed).toEqual([])
  expect(await pool.take(profile, '/w', 's1', env)).toBe(a.rpc)
  await pool.dispose()
  expect(a.closed).toEqual(['a'])
  expect(b.closed).toEqual(['b'])
  expect(c.closed).toEqual(['c'])
})

it('only addresses or invalidates sessions belonging to the pool Provider', async () => {
  const pool = new RotomRpcPool({ providerId: 'rotom' })
  const a = fakeRpc('a')
  pool.keep(profile, '/w', 's1', a.rpc as never, env)
  expect(pool.sessionObserver({ providerId: 'pi', agentProfileId: profile.id, cwd: '/w', externalSessionId: 's1' })).toBeUndefined()
  await pool.invalidate({ providerId: 'pi', agentProfileId: profile.id, cwd: '/w', externalSessionId: 's1' })
  expect(a.closed).toEqual([])
  await pool.invalidate({ providerId: 'rotom', agentProfileId: profile.id, cwd: '/w', externalSessionId: 's1' })
  expect(a.closed).toEqual(['a'])
  await pool.dispose()
})

it('invalidation does not close a session whose turn is still running', async () => {
  const pool = new RotomRpcPool()
  const a = fakeRpc('a')
  pool.keep(profile, '/w', 's1', a.rpc as never, env)
  expect(await pool.take(profile, '/w', 's1', env)).toBe(a.rpc)
  await pool.invalidate({ providerId: 'pi', agentProfileId: profile.id, cwd: '/w' })
  expect(a.closed).toEqual([])
  await pool.dispose()
  expect(a.closed).toEqual(['a'])
})

it('invalidation keeps a session that still owes a background result', async () => {
  const pool = new RotomRpcPool()
  const a = fakeRpc('a')
  pool.keep(profile, '/w', 's1', a.rpc as never, env)
  pool.syncBackgroundTasks(profile, '/w', 's1', undefined, ['job1'])
  await pool.invalidate({ providerId: 'pi', agentProfileId: profile.id, cwd: '/w' })
  expect(a.closed).toEqual([])
  pool.syncBackgroundTasks(profile, '/w', 's1', undefined, [])
  await pool.invalidate({ providerId: 'pi', agentProfileId: profile.id, cwd: '/w' })
  expect(a.closed).toEqual(['a'])
})

it('invalidation keeps a session with an active native continuation', async () => {
  const pool = new RotomRpcPool()
  const closed: string[] = []
  const active = {
    reusable: () => true,
    close: async () => { closed.push('active') },
    observer: { nativeTurnActive: true }
  }
  pool.keep(profile, '/w', 's1', active as never, env)
  await pool.invalidate({ providerId: 'pi', agentProfileId: profile.id, cwd: '/w' })
  expect(closed).toEqual([])
  active.observer.nativeTurnActive = false
  await pool.invalidate({ providerId: 'pi', agentProfileId: profile.id, cwd: '/w' })
  expect(closed).toEqual(['active'])
})

it('forced invalidation still closes a background-pinned session for a non-reusable resume', async () => {
  const pool = new RotomRpcPool()
  const a = fakeRpc('a')
  pool.keep(profile, '/w', 's1', a.rpc as never, env)
  pool.syncBackgroundTasks(profile, '/w', 's1', undefined, ['job1'])
  await pool.invalidate({ providerId: 'pi', agentProfileId: profile.id, cwd: '/w', externalSessionId: 's1' })
  expect(a.closed).toEqual(['a'])
})

it('C1: an idle Pi process lives for the configured window, not 60 seconds', async () => {
  vi.useFakeTimers()
  try {
    const pool = new RotomRpcPool({ idleMs: 20 * 60_000 })
    const a = fakeRpc('a')
    pool.keep(profile, '/w', 's1', a.rpc as never, env)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(a.closed).toEqual([])
    await vi.advanceTimersByTimeAsync(15 * 60_000)
    expect(a.closed).toEqual(['a'])
  } finally {
    vi.useRealTimers()
  }
})

// G4: the window is the short one because a released Pi session resumes by its native id, and a
// test reaches it with an explicit value instead of waiting two minutes.
it('G4: a kept Pi process lives exactly the window the pool was given', async () => {
  vi.useFakeTimers()
  try {
    const pool = new RotomRpcPool({ idleMs: 2 * 60_000 })
    const quick = fakeRpc('quick')
    pool.keep(profile, '/w', 's1', quick.rpc as never, env)
    await vi.advanceTimersByTimeAsync(2 * 60_000 - 1_000)
    expect(quick.closed).toEqual([])
    await vi.advanceTimersByTimeAsync(2_000)
    expect(quick.closed).toEqual(['quick'])
  } finally {
    vi.useRealTimers()
  }
})
