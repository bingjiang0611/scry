import type { ActiveRun } from '../../shared/trace'
import type { ProviderId } from '../../shared/provider'
import type { AgentForceKillScope, AgentSteerInput, AgentSteerResult, RuntimeProvider } from '../../shared/runtime'
import type { BackgroundTaskStopResult } from '../../shared/background-work'

export interface RunControl {
  setDiffPreviewDemand?: (demanded: boolean) => void
  runId: string
  providerId: ProviderId
  interrupt: () => void
  forceKill: () => void
  stopBackgroundTask: (taskId: string, options?: { attemptId?: string; childId?: string }) => Promise<BackgroundTaskStopResult>
  inspectBackgroundTask?: (taskId: string, options?: { attemptId?: string; childId?: string; lines?: number }) => Promise<import('../../shared/background-work').BackgroundTaskInspectResult>
  steer: (input: AgentSteerInput) => Promise<AgentSteerResult>
  /**
   * 硬杀当下的真实作用范围，直接来自 Provider handle。handle 还没创建时返回 undefined：
   * 没有可调用对象就不能声称已经发出 run-scoped 强制终止。
   */
  forceKillScope: () => AgentForceKillScope | undefined
  /** A5：共享 transport 是否只服务本 run；由 Provider handle 当下的事实回答。 */
  exclusiveKillAvailable: () => boolean
  cwd?: string
  resume?: string
  getExternalSessionId: () => string | undefined
  getProviderTurnId: () => string | undefined
  canonicalLifecycle: boolean
  runtimeProvider: RuntimeProvider
  runState: ActiveRun
  adoptSession: () => void
  cleanupProvisional: () => void
  finalizeTurnDiff: () => Promise<void>
  cancelTurnDiff: () => Promise<void>
  settled: Promise<void>
}
