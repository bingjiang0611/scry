import { llmPerformanceChannelHandlers, providerCommandChannelHandlers, recorderContentChannelHandlers, skillChannelHandlers, usageChannelHandlers, workspaceDiffChannelHandlers } from '../../main/bootstrap/query-channels'
import type { LocalOpHandler } from '../../main/remote/host-local-ops'
import type { DaemonLocalOpGroup } from './deps'
import { createQuotaQuery } from '../../main/quota/query'
import { backgroundWorkByRun } from '../../shared/background-work'

export const queryLocalOps: DaemonLocalOpGroup = ({ catalog, workspace, providers, session, runs, userDataDir }) => ({
  'agent:activeBackgroundWork': async () => {
    const ownership = await catalog.conversationStore().loadOwnership()
    const conversations = [...ownership.values()]
    const result: Array<{ runId: string; work: ReturnType<typeof backgroundWorkByRun>[number]['work'] }> = []
    for (const providerId of ['pi', 'rotom'] as const) {
      if (!providers.providerRegistry.isRegistered(providerId)) continue
      const facet = providers.providerRegistry.get(providerId).backgroundSession
      if (!facet?.active) continue
      for (const { context, work } of await facet.active()) {
        const owner = conversations.find((conversation) =>
          conversation.cwd === context.cwd &&
          conversation.bindings.some((binding) =>
            binding.providerId === providerId &&
            binding.agentProfileId === context.agentProfileId &&
            binding.nativeSessionId === context.externalSessionId &&
            !binding.retiredReason))
        for (const entry of backgroundWorkByRun(work)) {
          if (entry.work.phase === 'inactive' || entry.work.tasks.length === 0) continue
          result.push({
            runId: entry.runId,
            work: owner ? { ...entry.work, conversationId: owner.id } : entry.work
          })
        }
      }
    }
    return result
  },
  'agent:quotas': createQuotaQuery({
    smoke: providers.smokeProviderEnabled,
    disabled: id => providers.providerRegistry.isDisabled(id),
    withProviderOperation: session.withProviderOperation
  }),
  ...usageChannelHandlers({ userDataDir: () => userDataDir }),
  ...llmPerformanceChannelHandlers({ userDataDir: () => userDataDir, activeRuns: () => runs().activeStates() }),
  ...workspaceDiffChannelHandlers(workspace.resolveKnownProjectDirectory),
  ...recorderContentChannelHandlers({
    userDataDir: () => userDataDir,
    workspace: (appended) => appendedWorkspace(appended, workspace.resolveKnownProjectDirectory),
    stillCurrent: () => true
  }),
  ...skillChannelHandlers({ providerRegistry: providers.providerRegistry, withProviderOperation: session.withProviderOperation }),
  ...providerCommandChannelHandlers({ providerRegistry: providers.providerRegistry, withProviderOperation: session.withProviderOperation })
} as Record<string, LocalOpHandler>)

function appendedWorkspace(appended: unknown, resolveKnownProjectDirectory: (cwd: string) => string): string {
  if (appended === '') return ''
  if (typeof appended !== 'string') throw new Error('recorder_workspace_unavailable')
  try {
    return resolveKnownProjectDirectory(appended)
  } catch {
    throw new Error('recorder_workspace_unavailable')
  }
}
