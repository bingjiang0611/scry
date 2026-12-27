import {
  prepareOrchestrationInjection,
  type OrchestrationInjection
} from '../../main/providers/orchestration-injection'
import { startMcpBaseServer, type McpBaseServer, type McpBaseServerOptions } from './base-server'
import type { SessionCredentialRegistry } from './session-credential-registry'
import type { NativeSessionIdentity } from '../../host-runtime/orchestration/native-session-lookup'
import type { ProviderId } from '../../shared/provider'
import type { ToolGroupId, ToolGroupRegistry } from './tool-group'

/**
 * Owns the base endpoint and the credential of every Provider session (design §2.2).
 * One credential is issued per `{ sessionKey, providerSessionKey }` and reused for
 * every run in that Provider session, which is what lets a Provider keep its process
 * across turns. It is revoked when the Provider session is released, when the session
 * is deleted, and when the daemon exits.
 *
 * Starting is best effort: if the endpoint cannot start, `ensure` answers undefined
 * and the caller runs the Provider exactly as it would without the tools.
 */

export interface SessionInjectionScope {
  sessionKey: string
  providerSessionKey: string
  providerId: ProviderId
  groups: readonly ToolGroupId[]
  /** Lets attribution find the projection row the App key cannot name. */
  identity?: NativeSessionIdentity
  /** Projection keys the App can name itself; attribution tries them before the identity lookup. */
  projectionKeys?: readonly string[]
}

export interface SessionInjectionHost {
  readonly url: string | undefined
  ensure(scope: SessionInjectionScope): Promise<OrchestrationInjection | undefined>
  /**
   * Moves a held session onto the Provider's own name without re-issuing its credential. A run
   * that starts before the Provider names the session is keyed on a provisional name; adoption
   * makes the next turn compute the same scope and reuse the same app-server.
   */
  adopt(
    from: Pick<SessionInjectionScope, 'sessionKey' | 'providerSessionKey'>,
    to: Pick<SessionInjectionScope, 'sessionKey' | 'providerSessionKey' | 'identity'>
  ): number
  releaseProviderSession(providerSessionKey: string): Promise<number>
  releaseSession(sessionKey: string): Promise<number>
  shutdown(): Promise<void>
  isAvailable(): boolean
}

export interface SessionInjectionHostOptions {
  credentials: SessionCredentialRegistry
  groups: ToolGroupRegistry
  /** A owns attribution; the endpoint asks it for the calling run on every call. */
  resolveCaller: McpBaseServerOptions['resolveCaller']
  onLimitHit?: McpBaseServerOptions['onLimitHit']
  privateRoot?: string
  /** Tests only: bind an already started endpoint. */
  server?: McpBaseServer
}

interface Held {
  injection: OrchestrationInjection
  providerId: ProviderId
  groups: string
  /** The key the credential is filed under. Adoption moves it to the Provider's own name. */
  credentialScope: { providerSessionKey: string }
  projectionKeys?: readonly string[]
  revoked: boolean
}

const keyOf = (scope: Pick<SessionInjectionScope, 'sessionKey' | 'providerSessionKey'>): string =>
  `${scope.sessionKey}\u0000${scope.providerSessionKey}`

export async function startSessionInjectionHost(options: SessionInjectionHostOptions): Promise<SessionInjectionHost> {
  const held = new Map<string, Held>()
  let server = options.server
  if (!server) {
    try {
      server = await startMcpBaseServer({
        credentials: options.credentials,
        groups: options.groups,
        resolveCaller: options.resolveCaller,
        ...(options.onLimitHit ? { onLimitHit: options.onLimitHit } : {})
      })
    } catch (error) {
      console.warn('[scry] orchestration endpoint did not start; tools stay unavailable:', error instanceof Error ? error.message : 'unknown')
      server = undefined
    }
  }

  const dispose = async (key: string): Promise<boolean> => {
    const entry = held.get(key)
    if (!entry) return false
    held.delete(key)
    await entry.injection.dispose()
    return true
  }

  const sweep = setInterval(() => {
    options.credentials.sweep()
    for (const [key, entry] of held) {
      if (options.credentials.peek(entry.injection.credential)) continue
      entry.revoked = true
      void dispose(key)
    }
  }, 60 * 60_000)
  sweep.unref()

  return {
    get url() {
      // A closed endpoint must not be handed out: a caller would write an injection that points
      // at a socket nobody listens on.
      return server?.isAvailable() ? server.url : undefined
    },
    isAvailable: () => server?.isAvailable() === true,

    async ensure(scope) {
      if (!server || !server.isAvailable()) return undefined
      const key = keyOf(scope)
      const groups = [...scope.groups].sort().join(',')
      const existing = held.get(key)
      if (existing && existing.providerId === scope.providerId && existing.groups === groups) {
        // Trusted turn start: refresh liveness (and revive a soft-expired credential whose
        // subprocess is still alive). If the credential was revoked or swept, fall through
        // to dispose the stale entry and issue a fresh one instead of poisoning the session.
        if (options.credentials.touch(existing.injection.credential)) {
          return existing.injection
        }
      }
      // A different Provider, grant set, or revoked credential under the same key is a new session generation.
      await dispose(key)
      const credentialScope = { providerSessionKey: scope.providerSessionKey }
      const { credential } = options.credentials.issue({
        sessionKey: scope.sessionKey,
        providerSessionKey: scope.providerSessionKey,
        providerId: scope.providerId,
        ...(scope.identity ? { identity: scope.identity } : {}),
        ...(scope.projectionKeys ? { projectionKeys: scope.projectionKeys } : {}),
        groups: scope.groups
      })
      const entryRef: { current?: Held } = {}
      const injection = await prepareOrchestrationInjection({
        providerId: scope.providerId,
        sessionTools: options.groups.for({ granted: scope.groups, providerId: scope.providerId })
          .some(group => group.id === 'session' && group.tools.some(tool => tool.name === 'scry_session_delegate')),
        providerSessionKey: scope.providerSessionKey,
        url: server.url,
        credential,
        // Reads the key at dispose time: adoption moves it, and revoking the name the session
        // no longer holds would leave the credential behind. Guarded so a release path that
        // already revoked synchronously cannot later revoke a freshly ensured credential.
        revoke: () => {
          if (entryRef.current?.revoked) return 0
          if (entryRef.current) entryRef.current.revoked = true
          return options.credentials.revokeProviderSession(credentialScope.providerSessionKey)
        },
        releaseKey: () => credentialScope.providerSessionKey,
        ...(options.privateRoot ? { privateRoot: options.privateRoot } : {})
      })
      const heldEntry: Held = { injection, providerId: scope.providerId, groups, credentialScope, revoked: false, ...(scope.projectionKeys ? { projectionKeys: scope.projectionKeys } : {}) }
      entryRef.current = heldEntry
      held.set(key, heldEntry)
      return injection
    },

    adopt(from, to) {
      const fromKey = keyOf(from)
      const entry = held.get(fromKey)
      const moved = options.credentials.adopt(from, to)
      if (!entry) return moved
      held.delete(fromKey)
      entry.credentialScope.providerSessionKey = to.providerSessionKey
      held.set(keyOf(to), entry)
      return moved
    },

    async releaseProviderSession(providerSessionKey) {
      const matching: Held[] = []
      for (const [key, entry] of [...held.entries()]) {
        if (!key.endsWith(`\u0000${providerSessionKey}`)) continue
        held.delete(key)
        entry.revoked = true
        matching.push(entry)
      }
      // Revoke synchronously before awaiting async cleanup so a concurrent ensure()
      // for the same key cannot have its fresh credential revoked after yielding.
      const revoked = options.credentials.revokeProviderSession(providerSessionKey)
      for (const entry of matching) await entry.injection.dispose()
      return Math.max(matching.length, revoked)
    },

    async releaseSession(sessionKey) {
      const matching: Held[] = []
      for (const [key, entry] of [...held.entries()]) {
        if (!key.startsWith(`${sessionKey}\u0000`) && !entry.projectionKeys?.includes(sessionKey)) continue
        held.delete(key)
        entry.revoked = true
        matching.push(entry)
      }
      // Revoke synchronously before awaiting async cleanup so a concurrent ensure()
      // for the same key cannot have its fresh credential revoked after yielding.
      // A projection-keyed entry files its credential under the attention key, so the
      // session key alone does not reach it; revoke each matched entry's own key too.
      const bySession = options.credentials.revokeSession(sessionKey)
      const byEntry = matching.reduce((sum, entry) => sum + options.credentials.revokeProviderSession(entry.credentialScope.providerSessionKey), 0)
      for (const entry of matching) await entry.injection.dispose()
      return Math.max(matching.length, bySession + byEntry)
    },

    async shutdown() {
      clearInterval(sweep)
      for (const key of [...held.keys()]) await dispose(key)
      options.credentials.revokeAll()
      await server?.close()
    }
  }
}
