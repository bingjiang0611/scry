import { createHash, randomBytes } from 'node:crypto'
import type { NativeSessionIdentity } from '../../host-runtime/orchestration/native-session-lookup'
import type { ProviderId } from '../../shared/provider'
import type { ToolGroupId } from './tool-group'

/**
 * Session-bound credentials for the base MCP endpoint (design §2.2). One credential
 * belongs to one Provider session, is stored only as a hash, and is resolved on
 * every call so the endpoint can look up that session's current run. Nothing here
 * logs or returns the credential text after `issue`.
 */

export interface SessionCredentialScope {
  /** What the App calls this session. A live run may be filed under a different projection key. */
  sessionKey: string
  providerSessionKey: string
  providerId: ProviderId
  groups: readonly ToolGroupId[]
  /**
   * The Provider's own identity for the session. Attribution uses it to find the projection
   * row when the App key misses: a fresh run is filed under the App run id and a resumed one
   * under a native digest, so the App side cannot name either key itself.
   */
  identity?: NativeSessionIdentity
  /**
   * Projection keys the App can name itself: a conversation id for a managed conversation, the
   * App run id for a fresh run. Tried before the identity, because they need no lookup.
   */
  projectionKeys?: readonly string[]
}

export interface SessionCredentialRecord extends SessionCredentialScope {
  /** sha256 hex of the credential text. The text itself is never kept. */
  credentialHash: string
  generation: number
  idleSince: number
}

export interface SessionCredentialRegistry {
  issue(scope: SessionCredentialScope): { credential: string; generation: number }
  /** Refreshes liveness on an active hit; marks expired without deleting so trusted `touch` can revive a live subprocess. */
  resolve(credential: string): SessionCredentialRecord | undefined
  /** Trusted host turn-start refresh: revives an idle-expired credential still owned by a live session, returning false if revoked/unknown. */
  touch(credential: string): boolean
  /** The same lookup without refreshing or dropping, so a caller can tell expiry from unknown. */
  peek(credential: string): { record: SessionCredentialRecord; expired: boolean } | undefined
  /**
   * Moves a credential onto the Provider's own session id once the Provider names it. The secret
   * stays the same, so a Provider process keyed by it keeps serving the same session.
   */
  adopt(
    from: Pick<SessionCredentialScope, 'sessionKey' | 'providerSessionKey'>,
    to: Pick<SessionCredentialScope, 'sessionKey' | 'providerSessionKey' | 'identity'>
  ): number
  /** Revoked on Provider session release. Returns how many credentials were dropped. */
  revokeProviderSession(providerSessionKey: string): number
  /** Revoked on session archive or delete. */
  revokeSession(sessionKey: string): number
  /** Snapshot of live credential scopes (identifiers only, never secret text). */
  list(): readonly SessionCredentialRecord[]
  /** Revoked on daemon restart and App exit. */
  revokeAll(): number
  /** Drops credentials idle for at least the configured TTL. */
  sweep(): number
}

/**
 * Idle credentials stop authenticating on `/mcp` after 24 hours of inactivity.
 * Records stay until explicit revocation or sweep so a trusted new turn on a live
 * subprocess can `touch` and refresh the token it still holds; MCP requests cannot.
 */
export const SESSION_CREDENTIAL_IDLE_TTL_MS = 24 * 60 * 60_000

interface AliveMark {
  wallMs: number
  monotonicMs: number
}

interface Entry {
  record: SessionCredentialRecord
  groups: readonly ToolGroupId[]
  lastAlive: AliveMark
  /** Set when an MCP request observes the token idle; only trusted `touch` clears it. */
  expired: boolean
}

const CREDENTIAL_BYTES = 32

function idleElapsedMs(since: AliveMark, current: AliveMark): number {
  // The larger reading wins: stepping the wall clock back cannot extend liveness,
  // and wall time that passes while the host sleeps still counts.
  return Math.max(current.wallMs - since.wallMs, current.monotonicMs - since.monotonicMs)
}

function credentialHash(credential: string): string {
  return createHash('sha256').update(credential).digest('hex')
}

function scopeKey(scope: Pick<SessionCredentialScope, 'sessionKey' | 'providerSessionKey'>): string {
  return `${scope.sessionKey}\u0000${scope.providerSessionKey}`
}

function assertScope(scope: SessionCredentialScope): readonly ToolGroupId[] {
  if (typeof scope.sessionKey !== 'string' || scope.sessionKey === '') throw new Error('Credential scope needs a sessionKey')
  if (typeof scope.providerSessionKey !== 'string' || scope.providerSessionKey === '') {
    throw new Error('Credential scope needs a providerSessionKey')
  }
  if (typeof scope.providerId !== 'string') throw new Error('Credential scope needs a providerId')
  if (!Array.isArray(scope.groups) || !scope.groups.every((id) => typeof id === 'string' && id !== '')) {
    throw new Error('Credential scope needs tool group ids')
  }
  // A group list is a set: duplicates would otherwise show up twice in tools/list.
  return Object.freeze([...new Set(scope.groups)])
}

export function createSessionCredentialRegistry(options: {
  now?: () => number
  /** Test seam: drive monotonic time separately from wall time. Defaults to `now` when provided, else `process.hrtime.bigint()`. */
  monotonicNow?: () => number
  idleTtlMs?: number
} = {}): SessionCredentialRegistry {
  const wallNow = options.now ?? (() => Date.now())
  const monotonicNow = options.monotonicNow ?? options.now ?? (() => Number(process.hrtime.bigint() / 1_000_000n))
  const aliveMark = (): AliveMark => ({ wallMs: wallNow(), monotonicMs: monotonicNow() })
  const idleTtlMs = options.idleTtlMs ?? SESSION_CREDENTIAL_IDLE_TTL_MS
  if (!Number.isSafeInteger(idleTtlMs) || idleTtlMs < 1) throw new Error('idleTtlMs must be a positive integer')

  const byHash = new Map<string, Entry>()
  /** One counter per credential scope, so a re-issued Provider session gets a new generation. */
  const generations = new Map<string, number>()

  const drop = (hash: string): boolean => byHash.delete(hash)

  return {
    issue(scope) {
      const groups = assertScope(scope)
      const credential = randomBytes(CREDENTIAL_BYTES).toString('hex')
      const hash = credentialHash(credential)
      const generation = (generations.get(scopeKey(scope)) ?? 0) + 1
      const alive = aliveMark()
      generations.set(scopeKey(scope), generation)
      byHash.set(hash, {
        record: {
          sessionKey: scope.sessionKey,
          providerSessionKey: scope.providerSessionKey,
          providerId: scope.providerId,
          ...(scope.identity ? { identity: scope.identity } : {}),
          ...(scope.projectionKeys ? { projectionKeys: scope.projectionKeys } : {}),
          groups,
          credentialHash: hash,
          generation,
          idleSince: alive.wallMs
        },
        groups,
        lastAlive: alive,
        expired: false
      })
      return { credential, generation }
    },

    list() {
      return [...byHash.values()].map((entry) => entry.record)
    },

    resolve(credential) {
      if (typeof credential !== 'string' || credential === '') return undefined
      const entry = byHash.get(credentialHash(credential))
      if (!entry || entry.expired) return undefined
      const alive = aliveMark()
      if (idleElapsedMs(entry.lastAlive, alive) >= idleTtlMs) {
        // Keep the record until explicit revocation or sweep so a trusted host turn can
        // `touch` and revive the token held by a live subprocess; MCP requests cannot.
        entry.expired = true
        return undefined
      }
      entry.lastAlive = alive
      entry.record.idleSince = alive.wallMs
      return { ...entry.record, groups: entry.groups }
    },

    touch(credential) {
      if (typeof credential !== 'string' || credential === '') return false
      const entry = byHash.get(credentialHash(credential))
      if (!entry) return false
      const alive = aliveMark()
      entry.lastAlive = alive
      entry.record.idleSince = alive.wallMs
      entry.expired = false
      return true
    },

    peek(credential) {
      if (typeof credential !== 'string' || credential === '') return undefined
      const entry = byHash.get(credentialHash(credential))
      if (!entry) return undefined
      const alive = aliveMark()
      return {
        record: { ...entry.record, groups: entry.groups },
        expired: entry.expired || idleElapsedMs(entry.lastAlive, alive) >= idleTtlMs
      }
    },

    adopt(from, to) {
      let moved = 0
      for (const entry of byHash.values()) {
        const record = entry.record
        if (record.sessionKey !== from.sessionKey || record.providerSessionKey !== from.providerSessionKey) continue
        record.sessionKey = to.sessionKey
        record.providerSessionKey = to.providerSessionKey
        if (to.identity) record.identity = to.identity
        moved++
      }
      return moved
    },

    revokeProviderSession(providerSessionKey) {
      let removed = 0
      for (const [hash, entry] of byHash) {
        if (entry.record.providerSessionKey !== providerSessionKey) continue
        drop(hash)
        removed++
      }
      return removed
    },

    revokeSession(sessionKey) {
      let removed = 0
      for (const [hash, entry] of byHash) {
        if (entry.record.sessionKey !== sessionKey) continue
        drop(hash)
        removed++
      }
      return removed
    },

    revokeAll() {
      const removed = byHash.size
      byHash.clear()
      generations.clear()
      return removed
    },

    sweep() {
      const current = aliveMark()
      const scopes = new Set<string>()
      let removed = 0
      for (const [hash, entry] of byHash) {
        if (!entry.expired && idleElapsedMs(entry.lastAlive, current) < idleTtlMs) {
          scopes.add(scopeKey(entry.record))
          continue
        }
        drop(hash)
        removed++
      }
      for (const key of generations.keys()) {
        if (!scopes.has(key)) generations.delete(key)
      }
      return removed
    }
  }
}
