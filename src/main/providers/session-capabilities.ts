import type { ProviderId } from '../../shared/provider'
import type { ProviderAdapter, ProviderSessionCapabilities } from './types'

/**
 * C1/C2/G4/G5: what each Provider can do inside one live session, declared in one table instead of
 * being assumed by the dispatcher. Every field here has a production reader:
 *
 * - `nativeSteer`: the run really admits input into the live turn. Claude declares false because Scry
 *   does not admit mid-turn input there yet; a Provider without it is interrupted and restarted,
 *   never reported as steered.
 * - `nativeResume`: a released session can be continued by its native id. Without it, releasing the
 *   process throws the conversation away, so the idle window is the thirty-minute one.
 * - `sessionPermissionRules`: an accepted "本次会话允许" rule survives the process because the Provider
 *   takes a settings allow list Scry can send again on the next launch.
 * - `backgroundWork`: whether the Provider has background work that Scry tracks at all.
 * - `backgroundWake`: whether that work wakes its run when it finishes.
 * - `resumeFailureVerified`: whether a real CLI sample of a lost session was recognized, which is
 *   what lets C4 open a fresh session automatically. Qoder exits with code 42 and no attributable
 *   text, and Pi/OpenCode/Antigravity/Claude have no sample yet, so they declare false.
 */
const ANTIGRAVITY: ProviderSessionCapabilities = {
  nativeSteer: false,
  nativeResume: true,
  resumeFailureVerified: false,
  sessionPermissionRules: false,
  backgroundWork: 'none',
  backgroundWake: false
}

export const PROVIDER_SESSION_CAPABILITIES: Record<ProviderId, ProviderSessionCapabilities> = {
  // No Claude session is kept: each turn starts a CLI, so there is nothing to switch online either.
  claude: {
    nativeSteer: false,
    nativeResume: true,
    resumeFailureVerified: false,
    sessionPermissionRules: true,
    // Claude does run background work, but stopping or waking it is out of this scope.
    backgroundWork: 'native',
    backgroundWake: false
  },
  qoder: {
    nativeSteer: true,
    nativeResume: true,
    resumeFailureVerified: false,
    sessionPermissionRules: true,
    backgroundWork: 'native',
    backgroundWake: true
  },
  // A2: these four have no settings allow list Scry can re-send. Their in-process permission grants
  // die with the process, so the App does not offer "本次会话允许" for them.
  codex: {
    nativeSteer: true,
    nativeResume: true,
    resumeFailureVerified: true,
    sessionPermissionRules: false,
    backgroundWork: 'none',
    backgroundWake: false
  },
  opencode: {
    nativeSteer: false,
    nativeResume: true,
    resumeFailureVerified: false,
    sessionPermissionRules: false,
    backgroundWork: 'none',
    backgroundWake: false
  },
  pi: {
    nativeSteer: true,
    nativeResume: true,
    resumeFailureVerified: false,
    sessionPermissionRules: false,
    backgroundWork: 'native',
    backgroundWake: true
  },
  rotom: {
    nativeSteer: true,
    nativeResume: true,
    resumeFailureVerified: false,
    sessionPermissionRules: false,
    backgroundWork: 'native',
    backgroundWake: true
  },
  antigravity: ANTIGRAVITY
}

/** A2: whether a Provider accepts a persisted "本次会话允许" rule, read from the same table. */
export function providerKeepsSessionRules(providerId: ProviderId): boolean {
  return PROVIDER_SESSION_CAPABILITIES[providerId]?.sessionPermissionRules === true
}

/** G4: whether releasing the process keeps the conversation reachable through its native id. */
export function providerResumesSession(providerId: ProviderId): boolean {
  return PROVIDER_SESSION_CAPABILITIES[providerId]?.nativeResume === true
}

/** C3(b)/G5: whether background work can wake the run that started it. */
export function providerWakesOnBackgroundWork(providerId: ProviderId): boolean {
  return PROVIDER_SESSION_CAPABILITIES[providerId]?.backgroundWake === true
}

/** G5: whether the Provider has background work whose loss must be reported. */
export function providerHasBackgroundWork(providerId: ProviderId): boolean {
  return (PROVIDER_SESSION_CAPABILITIES[providerId]?.backgroundWork ?? 'none') !== 'none'
}

/** C2: whether the Provider admits input into the running turn. */
export function providerSteersNatively(providerId: ProviderId): boolean {
  return PROVIDER_SESSION_CAPABILITIES[providerId]?.nativeSteer === true
}

/** Attaches the declared capabilities so `ProviderAdapter.sessionCapabilities` is never absent. */
export function withSessionCapabilities(adapter: ProviderAdapter): ProviderAdapter {
  const capabilities = PROVIDER_SESSION_CAPABILITIES[adapter.id]
  if (!capabilities) throw new Error(`Provider ${adapter.id} 缺少会话能力声明`)
  return adapter.sessionCapabilities ? adapter : { ...adapter, sessionCapabilities: capabilities }
}