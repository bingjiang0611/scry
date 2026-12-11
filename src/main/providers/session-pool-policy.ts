import type {
  ProviderBackgroundLostRecord,
  ProviderSessionReleaseReason
} from '../../host-runtime/provider-sessions/session-registry'
import type { ProviderId } from '../../shared/provider'
import { providerResumesSession } from './session-capabilities'

/**
 * C1/G4: every Provider that keeps a process reads the same lifetime policy, so "released because
 * idle" means the same thing everywhere and the shared registry can hold all of them.
 *
 * Idle is two minutes when the released session can be resumed by its native id and thirty minutes
 * when it cannot. There is no cap: the baseline dropped the global session limit, so a busy machine
 * opens as many sessions as it has conversations instead of evicting one.
 */
export function sessionIdleWindowMs(
  env: Readonly<Record<string, string | undefined>>,
  variable: string,
  resumable = true
): number {
  const fallback = resumable ? 2 * 60_000 : 30 * 60_000
  const raw = Number(env[variable])
  if (!Number.isFinite(raw) || raw <= 0) return fallback
  return Math.max(1, Math.trunc(raw))
}

/**
 * A test pins the window through the same variable production reads. The id is a `ProviderId`, so a
 * pool cannot ask the capability table about a name it does not declare and silently get "cannot
 * resume" (which is how Qoder got the thirty-minute window).
 */
export function idleWindowFor(providerId: ProviderId, env: Readonly<Record<string, string | undefined>>, variable: string): number {
  return sessionIdleWindowMs(env, variable, providerResumesSession(providerId))
}

export interface SessionLifecycleObserver {
  onOpened?: (key: string, provider: string, at: number, generation?: number) => void
  onNativeSessionId?: (key: string, nativeSessionId: string, generation?: number) => void
  onReleased?: (key: string, reason: ProviderSessionReleaseReason, at: number, generation?: number, orchestrationKey?: string) => void
  /** G5: the session ended while it still owed the conversation a background result. */
  onBackgroundLost?: (record: ProviderBackgroundLostRecord) => void
}