import type { ProviderContext } from '@shared/provider'
import type { ProjectMeta } from '../../preload'
import { hostQueueSessionIdentity } from './host-queue-identity'
import { useSessionHostQueueWithRelease } from './useHostQueue'

/**
 * D1: the host queue for the session on screen, asked with the identity that session was recorded
 * with. The composer's current selection is only a stand-in until the session has a record, so the
 * caller passes both and this hook decides — a caller cannot forget to resolve it.
 */
export function useActiveSessionHostQueue(input: {
  activeSessionId: string | null
  providerContext: Pick<ProviderContext, 'providerId' | 'agentProfileId'>
  cwd: string | null
  projects: readonly ProjectMeta[]
  refreshKey: string | number
}): ReturnType<typeof useSessionHostQueueWithRelease> {
  const identity = hostQueueSessionIdentity({
    sessionId: input.activeSessionId,
    selectedProviderId: input.providerContext.providerId,
    selectedProfileId: input.providerContext.agentProfileId ?? null,
    selectedCwd: input.cwd,
    projects: input.projects
  })
  return useSessionHostQueueWithRelease(
    { sessionId: input.activeSessionId, ...identity },
    input.refreshKey
  )
}
