import { shellEnv } from '../main/claude-locate'
import { usageAnalyticsQuery } from '../main/db'
import { readLlmPerformanceHistory } from '../main/llm-performance-history'
import { buildMcpExecutionSnapshot } from '../main/mcp-execution-trust'
import type { ProviderRegistry } from '../main/providers/registry'
import type { ToolPanelSources } from '../main/remote/host-controller-types'
import { isMcpGuardReport } from '../shared/mcpguard-report'
import type { McpSnapshot, ProviderId } from '../shared/provider'
import { summarizeRunningLlmSessions } from '../shared/llm-performance'
import type { ActiveRun } from '../shared/trace'

export function createDaemonToolPanels(deps: {
  userDataDir: string
  providerRegistry: Pick<ProviderRegistry, 'isRegistered' | 'isDisabled' | 'mcpSnapshot'>
  activeRuns: () => ActiveRun[]
  homeDir: string
  currentCwd: () => string | undefined
  remoteProjectRoots: () => string[]
}): ToolPanelSources {
  const hostCwd = (): string =>
    deps.currentCwd() ?? deps.remoteProjectRoots()[0] ?? deps.homeDir

  return {
    analytics: (rangeDays) => usageAnalyticsQuery(rangeDays),
    llmPerformance: async () => [
      await readLlmPerformanceHistory(deps.userDataDir),
      summarizeRunningLlmSessions(deps.activeRuns())
    ],
    mcpTrust: async ({ providerId }) => {
      if (!deps.providerRegistry.isRegistered(providerId as ProviderId)) {
        return { snapshot: null, unavailable: '该 Provider 未在本机注册' }
      }
      const provider = providerId as ProviderId
      if (deps.providerRegistry.isDisabled(provider)) {
        return { snapshot: null, unavailable: '该 Provider 已停用' }
      }
      const cwd = hostCwd()
      const context = { providerId: provider, cwd }
      let snapshot: McpSnapshot | null
      try {
        const envelope = await deps.providerRegistry.mcpSnapshot(context, false)
        snapshot = envelope.data
      } catch {
        return { snapshot: null, unavailable: '无法读取 MCP 配置状态' }
      }
      if (!snapshot) return { snapshot: null, unavailable: '该 Provider 没有可用的 MCP 配置状态' }

      let scan: unknown
      if (provider !== 'pi') {
        try {
          const verified = buildMcpExecutionSnapshot({
            providerId: provider,
            cwd,
            homeDir: deps.homeDir,
            settingSources: provider === 'claude' ? process.env.SCRY_CLAUDE_SETTING_SOURCES : undefined,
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
