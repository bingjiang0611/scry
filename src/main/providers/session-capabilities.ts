import type { ProviderAdapter, ProviderSessionCapabilities } from './types'

/**
 * C1/C2/G4/G5: what each Provider can do inside one live session, declared in one table instead of
 * being assumed by the dispatcher. Every field here has a production reader:
 *
 * - `persistentProcess`: the Provider keeps a process between turns, so one session host owns it.
 * - `nativeSteer`: the run really admits input into the live turn. Claude declares false because Scry
 *   does not admit mid-turn input there yet; a Provider without it is interrupted and restarted,
 *   never reported as steered.
 * - `nativeResume`: a released session can be continued by its native id. Without it, releasing the
 *   process throws the conversation away, so the idle window is the thirty-minute one.
 * - `sessionPermissionRules`: an accepted "本次会话允许" rule survives the process because the Provider
 *   takes a settings allow list Scry can send again on the next launch.
 * - `backgroundWork`: whether the Provider has background work that Scry tracks at all.
 * - `backgroundWake`: whether that work wakes its run when it finishes.
 */
const ANTIGRAVITY: ProviderSessionCapabilities = {
  persistentProcess: true,
  nativeSteer: false,
  nativeResume: true,
  sessionPermissionRules: false,
  backgroundWork: 'none',
  backgroundWake: false
}

export const PROVIDER_SESSION_CAPABILITIES: Record<string, ProviderSessionCapabilities> = {
  // No Claude session is kept: each turn starts a CLI, so there is nothing to switch online either.
  claude: {
    persistentProcess: false,
    nativeSteer: false,
    nativeResume: true,
    sessionPermissionRules: true,
    // Claude does run background work, but stopping or waking it is out of this scope.
    backgroundWork: 'native',
    backgroundWake: false
  },
  qoder: {
    persistentProcess: true,
    nativeSteer: true,
    nativeResume: true,
    sessionPermissionRules: true,
    backgroundWork: 'native',
    backgroundWake: true
  },
  // A2: these four have no settings allow list Scry can re-send. Their in-process permission grants
  // die with the process, so the App does not offer "本次会话允许" for them.
  codex: {
    persistentProcess: true,
    nativeSteer: true,
    nativeResume: true,
    sessionPermissionRules: false,
    backgroundWork: 'none',
    backgroundWake: false
  },
  opencode: {
    persistentProcess: true,
    nativeSteer: false,
    nativeResume: true,
    sessionPermissionRules: false,
    backgroundWork: 'none',
    backgroundWake: false
  },
  pi: {
    persistentProcess: true,
    nativeSteer: true,
    nativeResume: true,
    sessionPermissionRules: false,
    backgroundWork: 'native',
    backgroundWake: true
  },
  antigravity: ANTIGRAVITY
}

/** The declaration for one Provider. An unknown id has no session support, never a default grant. */
export function providerSessionCapabilities(providerId: string): ProviderSessionCapabilities | undefined {
  return PROVIDER_SESSION_CAPABILITIES[providerId]
}

/** A2: whether a Provider accepts a persisted "本次会话允许" rule, read from the same table. */
export function providerKeepsSessionRules(providerId: string): boolean {
  return PROVIDER_SESSION_CAPABILITIES[providerId]?.sessionPermissionRules === true
}

/** G4: whether releasing the process keeps the conversation reachable through its native id. */
export function providerResumesSession(providerId: string): boolean {
  return PROVIDER_SESSION_CAPABILITIES[providerId]?.nativeResume === true
}

/** C3(b)/G5: whether background work can wake the run that started it. */
export function providerWakesOnBackgroundWork(providerId: string): boolean {
  return PROVIDER_SESSION_CAPABILITIES[providerId]?.backgroundWake === true
}

/** G5: whether the Provider has background work whose loss must be reported. */
export function providerHasBackgroundWork(providerId: string): boolean {
  return (PROVIDER_SESSION_CAPABILITIES[providerId]?.backgroundWork ?? 'none') !== 'none'
}

/** G4: whether idle lifetime applies to this Provider at all. */
export function providerKeepsProcess(providerId: string): boolean {
  return PROVIDER_SESSION_CAPABILITIES[providerId]?.persistentProcess === true
}

/** C2: whether the Provider admits input into the running turn. */
export function providerSteersNatively(providerId: string): boolean {
  return PROVIDER_SESSION_CAPABILITIES[providerId]?.nativeSteer === true
}

/** Attaches the declared capabilities so `ProviderAdapter.sessionCapabilities` is never absent. */
export function withSessionCapabilities(adapter: ProviderAdapter): ProviderAdapter {
  const capabilities = PROVIDER_SESSION_CAPABILITIES[adapter.id]
  if (!capabilities) throw new Error(`Provider ${adapter.id} 缺少会话能力声明`)
  return adapter.sessionCapabilities ? adapter : { ...adapter, sessionCapabilities: capabilities }
}