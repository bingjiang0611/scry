import { shellEnv } from '../main/claude-locate'
import { usageAnalyticsQuery } from '../main/db'
import { readLlmPerformanceHistory } from '../main/llm-performance-history'
import { buildMcpExecutionSnapshot } from '../main/mcp-execution-trust'
import type { PiAgentProductId } from '../main/pi-agent-profiles'
import type { ProviderRegistry } from '../main/providers/registry'
import type { ToolPanelSources } from '../main/remote/host-controller-types'
import { isMcpGuardReport } from '../shared/mcpguard-report'
import { isProviderId, type McpSnapshot, type ProviderId } from '../shared/provider'
import { summarizeRunningLlmSessions } from '../shared/llm-performance'
import type { ActiveRun } from '../shared/trace'

export function createDaemonToolPanels(deps: {
  userDataDir: string
  providerRegistry: Pick<ProviderRegistry, 'isRegistered' | 'isDisabled' | 'mcpSnapshot'>
  withProviderOperation: <T>(
    providerId: ProviderId,
    operation: () => T | Promise<T>,
    agentProfileId?: string
  ) => Promise<T>
  profileIds: (provider: PiAgentProductId) => Promise<string[]>
  activeRuns: () => ActiveRun[]
  homeDir: string
  currentCwd: () => string | undefined
  remoteProjectRoots: () => string[]
}): ToolPanelSources {
  const hostCwd = (): string =>
    deps.currentCwd() ?? deps.remoteProjectRoots()[0] ?? deps.homeDir

  // The phone specifies a product, not a profile. Lock that product and its
  // known profiles in a stable order without blocking its RPC sibling.
  const readProfileSnapshot = async (provider: PiAgentProductId, read: () => Promise<{ data: McpSnapshot | null }>) => {
    const profiles = [...new Set(await deps.profileIds(provider))].sort()
    const locks: Array<string | undefined> = [undefined, ...profiles]
    const run = (index: number): Promise<{ data: McpSnapshot | null }> => {
      if (index >= locks.length) return read()
      return deps.withProviderOperation(provider, () => run(index + 1), locks[index])
    }
    return run(0)
  }

  return {
    analytics: (rangeDays) => usageAnalyticsQuery(rangeDays),
    llmPerformance: async () => [
      await readLlmPerformanceHistory(deps.userDataDir),
      summarizeRunningLlmSessions(deps.activeRuns())
    ],
    mcpTrust: async ({ providerId }) => {
      if (!isProviderId(providerId) || !deps.providerRegistry.isRegistered(providerId)) {
        return { snapshot: null, unavailable: '该 Provider 未在本机注册' }
      }
      if (deps.providerRegistry.isDisabled(providerId)) {
        return { snapshot: null, unavailable: '该 Provider 已停用' }
      }
      const cwd = hostCwd()
      const context = { providerId, cwd }
      const profiled = providerId === 'pi' || providerId === 'rotom'
      let snapshot: McpSnapshot | null
      try {
        const envelope = profiled
          ? await readProfileSnapshot(providerId, () => deps.providerRegistry.mcpSnapshot(context, false))
          : await deps.providerRegistry.mcpSnapshot(context, false)
        snapshot = envelope.data
      } catch {
        return { snapshot: null, unavailable: '无法读取 MCP 配置状态' }
      }
      if (!snapshot) return { snapshot: null, unavailable: '该 Provider 没有可用的 MCP 配置状态' }

      let scan: unknown
      if (!profiled) {
        try {
          const verified = buildMcpExecutionSnapshot({
            providerId,
            cwd,
            homeDir: deps.homeDir,
            settingSources: providerId === 'claude' ? process.env.SCRY_CLAUDE_SETTING_SOURCES : undefined,
            env: shellEnv()
          })
          if (isMcpGuardReport(verified.report)) scan = verified.report
        } catch {
          scan = undefined
        }
      }
      return { snapshot, ...(scan ? { scan } : {}) }
    }
  }
}
