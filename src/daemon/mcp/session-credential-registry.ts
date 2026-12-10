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
  /** Refreshes `idleSince` on a hit. */
  resolve(credential: string): SessionCredentialRecord | undefined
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
  /** Revoked on daemon restart and App exit. */
  revokeAll(): number
  /** Drops credentials idle for at least the configured TTL. */
  sweep(now: number): number
}

/** Idle credentials expire after 30 minutes; every successful resolve refreshes the clock. */
export const SESSION_CREDENTIAL_IDLE_TTL_MS = 30 * 60_000

interface Entry {
  record: SessionCredentialRecord
  groups: readonly ToolGroupId[]
}

const CREDENTIAL_BYTES = 32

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
  idleTtlMs?: number
} = {}): SessionCredentialRegistry {
  const now = options.now ?? (() => Date.now())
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
          idleSince: now()
        },
        groups
      })
      return { credential, generation }
    },

    resolve(credential) {
      if (typeof credential !== 'string' || credential === '') return undefined
      const entry = byHash.get(credentialHash(credential))
      if (!entry) return undefined
      if (now() - entry.record.idleSince >= idleTtlMs) {
        drop(entry.record.credentialHash)
        return undefined
      }
      entry.record.idleSince = now()
      return { ...entry.record, groups: entry.groups }
    },

    peek(credential) {
      if (typeof credential !== 'string' || credential === '') return undefined
      const entry = byHash.get(credentialHash(credential))
      if (!entry) return undefined
      return {
        record: { ...entry.record, groups: entry.groups },
        expired: now() - entry.record.idleSince >= idleTtlMs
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

    sweep(at) {
      let removed = 0
      for (const [hash, entry] of byHash) {
        if (at - entry.record.idleSince < idleTtlMs) continue
        drop(hash)
        removed++
      }
      return removed
    }
  }
}
