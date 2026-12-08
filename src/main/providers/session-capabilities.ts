import type { ProviderAdapter, ProviderSessionCapabilities } from './types'

/**
 * C1/C2: what each Provider can do inside one live session, declared in one table instead of being
 * assumed by the dispatcher. A Provider that cannot steer mid-turn must be interrupted and
 * restarted for a follow-up; a Provider whose permission mode is a launch flag must be recreated,
 * not reconfigured, when the mode changes.
 */
/**
 * `nativeSteer` means the run really has a steer path that admits input into the live turn, and that its
 * capability event says `available`: Codex sends `turn/steer`, Pi sends over its RPC, Qoder pushes a
 * `priority: 'next'` message onto the kept session's input stream. Claude has no such path yet — its CLI
 * accepts input, but Scry does not admit mid-turn — so it says false instead of promising what a user
 * would only find out by trying. A Provider without it is interrupted and restarted, never silently
 * reported as steered.
 */
export const PROVIDER_SESSION_CAPABILITIES: Record<string, ProviderSessionCapabilities> = {
  // No Claude session is kept: each turn starts a CLI, so there is nothing to switch online either.
  // (C1 的 Claude 常驻会话按用户决定延后；表里说什么，运行就得是什么。)
  claude: { persistentProcess: false, nativeSteer: false, onlineModelSwitch: false, permissionModeInLaunchFlags: false, sessionPermissionRules: true },
  // A2: the Qoder SDK takes the same `settings.permissions.allow` list Claude does, so an accepted
  // rule is re-sent on the next launch of the session.
  qoder: { persistentProcess: true, nativeSteer: true, onlineModelSwitch: true, permissionModeInLaunchFlags: false, sessionPermissionRules: true },
  // A2: these four have no settings allow list Scry can re-send. Their in-process permission grants
  // die with the process, so the App does not offer "本次会话允许" for them.
  codex: { persistentProcess: true, nativeSteer: true, onlineModelSwitch: false, permissionModeInLaunchFlags: false, sessionPermissionRules: false },
  opencode: { persistentProcess: true, nativeSteer: false, onlineModelSwitch: false, permissionModeInLaunchFlags: false, sessionPermissionRules: false },
  pi: { persistentProcess: true, nativeSteer: true, onlineModelSwitch: false, permissionModeInLaunchFlags: false, sessionPermissionRules: false },
  antigravity: { persistentProcess: true, nativeSteer: false, onlineModelSwitch: true, permissionModeInLaunchFlags: true, sessionPermissionRules: false }
}

/** A2: whether a Provider accepts a persisted "本次会话允许" rule, read from the same table. */
export function providerKeepsSessionRules(providerId: string): boolean {
  return PROVIDER_SESSION_CAPABILITIES[providerId]?.sessionPermissionRules === true
}

/** Attaches the declared capabilities so `ProviderAdapter.sessionCapabilities` is never absent. */
export function withSessionCapabilities(adapter: ProviderAdapter): ProviderAdapter {
  const capabilities = PROVIDER_SESSION_CAPABILITIES[adapter.id]
  if (!capabilities) throw new Error(`Provider ${adapter.id} 缺少会话能力声明`)
  return adapter.sessionCapabilities ? adapter : { ...adapter, sessionCapabilities: capabilities }
}
