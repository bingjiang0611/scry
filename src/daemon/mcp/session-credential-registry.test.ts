import { describe, expect, it } from 'vitest'
import {
  createSessionCredentialRegistry,
  SESSION_CREDENTIAL_IDLE_TTL_MS,
  type SessionCredentialScope
} from './session-credential-registry'

const scope: SessionCredentialScope = {
  sessionKey: 'session-a',
  providerSessionKey: 'provider-a',
  providerId: 'codex',
  groups: ['history.read']
}

function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
  let current = start
  return { now: () => current, advance: (ms) => { current += ms } }
}

describe('session credential registry', () => {
  it('resolves an issued credential to its scope and keeps only the hash', () => {
    const registry = createSessionCredentialRegistry()
    const { credential, generation } = registry.issue(scope)
    const record = registry.resolve(credential)

    expect(generation).toBe(1)
    expect(record).toMatchObject(scope)
    expect(record?.credentialHash).toMatch(/^[0-9a-f]{64}$/)
    expect(record?.credentialHash).not.toContain(credential)
    expect(JSON.stringify(record)).not.toContain(credential)
    expect(Object.keys(record ?? {})).not.toContain('credential')
  })

  it('does not resolve an unknown or empty credential', () => {
    const registry = createSessionCredentialRegistry()
    registry.issue(scope)
    expect(registry.resolve('')).toBeUndefined()
    expect(registry.resolve('0'.repeat(64))).toBeUndefined()
  })

  it('soft-expires an idle credential on resolve, prevents MCP self-revival, and lets trusted touch revive it', () => {
    const time = clock()
    const registry = createSessionCredentialRegistry({ now: time.now, idleTtlMs: 30_000 })
    const { credential } = registry.issue(scope)

    time.advance(20_000)
    expect(registry.resolve(credential)).toBeDefined()
    time.advance(20_000)
    expect(registry.resolve(credential)).toBeDefined()
    time.advance(30_000)
    // Untrusted MCP resolve marks the entry expired and denies access, without deleting it.
    expect(registry.resolve(credential)).toBeUndefined()
    expect(registry.peek(credential)?.expired).toBe(true)
    // Stepping wall clock backward cannot revive an expired token via resolve.
    time.advance(-15_000)
    expect(registry.resolve(credential)).toBeUndefined()
    // Trusted host touch revives the record and refreshes its liveness window.
    expect(registry.touch(credential)).toBe(true)
    expect(registry.peek(credential)?.expired).toBe(false)
    expect(registry.resolve(credential)).toBeDefined()
    // Explicit revocation removes the record so touch can no longer revive it.
    expect(registry.revokeProviderSession(scope.providerSessionKey)).toBe(1)
    expect(registry.touch(credential)).toBe(false)
  })

  it('uses the larger of wall and monotonic elapsed time so backward wall jumps cannot extend liveness', () => {
    let wall = 100_000
    let mono = 10_000
    const registry = createSessionCredentialRegistry({
      now: () => wall,
      monotonicNow: () => mono,
      idleTtlMs: 30_000
    })
    const { credential } = registry.issue(scope)

    // Wall clock jumps backward by an hour while monotonic clock advances past TTL.
    wall -= 3_600_000
    mono += 30_000
    expect(registry.resolve(credential)).toBeUndefined()
    expect(registry.peek(credential)?.expired).toBe(true)
  })

  it('sweeps only credentials past the idle window', () => {
    const time = clock()
    const registry = createSessionCredentialRegistry({ now: time.now, idleTtlMs: 1_000 })
    const first = registry.issue(scope)
    time.advance(500)
    const second = registry.issue({ ...scope, providerSessionKey: 'provider-b' })

    time.advance(400)
    expect(registry.sweep(time.now())).toBe(0)
    time.advance(200)
    expect(registry.sweep(time.now())).toBe(1)
    expect(registry.resolve(first.credential)).toBeUndefined()
    expect(registry.resolve(second.credential)).toBeDefined()
  })

  it('revokes every credential of one Provider session and leaves other sessions alone', () => {
    const registry = createSessionCredentialRegistry()
    const a = registry.issue(scope)
    const b = registry.issue({ ...scope, providerSessionKey: 'provider-b' })
    const c = registry.issue({ ...scope, sessionKey: 'session-c', providerSessionKey: 'provider-a' })

    expect(registry.revokeProviderSession('provider-a')).toBe(2)
    expect(registry.resolve(a.credential)).toBeUndefined()
    expect(registry.resolve(c.credential)).toBeUndefined()
    expect(registry.resolve(b.credential)).toBeDefined()
  })

  it('revokes every Provider session of one session on archive or delete', () => {
    const registry = createSessionCredentialRegistry()
    const first = registry.issue(scope)
    const second = registry.issue({ ...scope, providerSessionKey: 'provider-b' })
    const other = registry.issue({ ...scope, sessionKey: 'session-c', providerSessionKey: 'provider-c' })

    expect(registry.revokeSession('session-a')).toBe(2)
    expect(registry.resolve(first.credential)).toBeUndefined()
    expect(registry.resolve(second.credential)).toBeUndefined()
    expect(registry.resolve(other.credential)).toBeDefined()
  })

  it('drops everything on daemon restart or App exit', () => {
    const registry = createSessionCredentialRegistry()
    const first = registry.issue(scope)
    const second = registry.issue({ ...scope, sessionKey: 'session-b', providerSessionKey: 'provider-b' })

    expect(registry.revokeAll()).toBe(2)
    expect(registry.resolve(first.credential)).toBeUndefined()
    expect(registry.resolve(second.credential)).toBeUndefined()
    expect(registry.revokeAll()).toBe(0)
  })

  it('gives a re-issued Provider session a new generation and a new credential', () => {
    const registry = createSessionCredentialRegistry()
    const first = registry.issue(scope)
    const second = registry.issue(scope)

    expect(second.generation).toBe(2)
    expect(second.credential).not.toBe(first.credential)
    expect(registry.resolve(first.credential)?.generation).toBe(1)
    expect(registry.resolve(second.credential)?.generation).toBe(2)
  })

  it('keeps the granted group list as a set', () => {
    const registry = createSessionCredentialRegistry()
    const { credential } = registry.issue({ ...scope, groups: ['session', 'session', 'history.read'] })
    expect(registry.resolve(credential)?.groups).toEqual(['session', 'history.read'])
  })

  it('rejects an incomplete scope instead of issuing a broad credential', () => {
    const registry = createSessionCredentialRegistry()
    expect(() => registry.issue({ ...scope, sessionKey: '' })).toThrow(/sessionKey/)
    expect(() => registry.issue({ ...scope, providerSessionKey: '' })).toThrow(/providerSessionKey/)
    expect(() => registry.issue({ ...scope, groups: [''] })).toThrow(/group/)
  })

  it('defaults to the twenty-four hour idle liveness window', () => {
    expect(SESSION_CREDENTIAL_IDLE_TTL_MS).toBe(24 * 60 * 60_000)
  })
})
