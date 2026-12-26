import { isProviderId } from '@shared/provider'
import { providerIdForAgentId, runtimeProviderForProviderId } from '@shared/runtime'

/** Remote inventory can prefix an already-qualified Rotom Profile with its Provider id. */
export function rotomAgentProfileIdOf(agent: { id: string; agentProfileId?: string } | string): string | undefined {
  const id = typeof agent === 'string' ? agent : agent.id
  if (providerIdForAgentId(id) !== 'rotom') return undefined
  const explicit = typeof agent === 'string' ? undefined : agent.agentProfileId
  const profile = explicit?.startsWith('rotom:') ? explicit : id
  if (profile === 'rotom') return 'rotom:default'
  return profile.startsWith('rotom:rotom:') ? profile.slice('rotom:'.length) : profile
}

/** Pi and Rotom share process controls while retaining separate session identities. */
export function usesPiRpcTransport(providerId: string | undefined): providerId is 'pi' | 'rotom' {
  return isProviderId(providerId) && runtimeProviderForProviderId(providerId) === 'pi_rpc'
}
