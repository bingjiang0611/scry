export interface LegacyRotomIdentity {
  providerId: string
  agentProfileId: string
}

const LEGACY_CUSTOM_PROFILE = /^pi:([a-f0-9]{16})$/
const ROTOM_CUSTOM_PROFILE = /^rotom:([a-f0-9]{16})$/

export function legacyRotomSuccessor(
  from: LegacyRotomIdentity,
  to: LegacyRotomIdentity,
  verifiedCustom: ReadonlySet<string> = new Set()
): boolean {
  if (from.providerId !== 'pi' || to.providerId !== 'rotom') return false
  if (from.agentProfileId === 'pi:rotom') return to.agentProfileId === 'rotom:default'
  if (!verifiedCustom.has(from.agentProfileId)) return false
  const legacy = LEGACY_CUSTOM_PROFILE.exec(from.agentProfileId)
  const successor = ROTOM_CUSTOM_PROFILE.exec(to.agentProfileId)
  return Boolean(legacy && successor && legacy[1] === successor[1])
}

export function legacyRotomCursorIdentities(
  providerId: string,
  agentProfileId: string | undefined
): Array<{ providerId: string; agentProfileId: string }> {
  if (providerId !== 'rotom' || !agentProfileId) return []
  if (agentProfileId === 'rotom:default') return [{ providerId: 'pi', agentProfileId: 'pi:rotom' }]
  const custom = ROTOM_CUSTOM_PROFILE.exec(agentProfileId)
  if (!custom) return []
  return [{ providerId: 'pi', agentProfileId: `pi:${custom[1]}` }]
}

export function managedPiContinuationKey(continuationKey: string): boolean {
  return /^pi:[a-f0-9]{64}$/.test(continuationKey)
}
