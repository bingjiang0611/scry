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
/**
 * Pi keeps a live session by default for thirty minutes. Unlike the shared fallback this does not
 * depend on whether the native id can be resumed: a kept process is what lets extensions report
 * work that outlives the answer. Precedence is an explicit positive `SCRY_PI_IDLE_MS`, then the
 * host setting, then thirty minutes. `SCRY_PI_IDLE_MS=0` stays "unset", as it always did.
 */
export type PiIdlePolicy = 15 | 30 | 60 | 120 | 'never'
export const PI_IDLE_POLICY_MINUTES: readonly PiIdlePolicy[] = [15, 30, 60, 120, 'never']
export const PI_DEFAULT_IDLE_MS = 30 * 60_000

export function parsePiIdlePolicy(value: unknown): PiIdlePolicy | undefined {
  if (value === 'never') return 'never'
  const minutes = Number(value)
  return PI_IDLE_POLICY_MINUTES.includes(minutes as PiIdlePolicy) ? minutes as PiIdlePolicy : undefined
}

export function piIdleWindowMs(
  env: Readonly<Record<string, string | undefined>>,
  setting?: PiIdlePolicy
): number {
  const raw = Number(env.SCRY_PI_IDLE_MS)
  if (Number.isFinite(raw) && raw > 0) return Math.max(1, Math.trunc(raw))
  if (setting === 'never') return Number.POSITIVE_INFINITY
  if (typeof setting === 'number') return setting * 60_000
  return PI_DEFAULT_IDLE_MS
}
