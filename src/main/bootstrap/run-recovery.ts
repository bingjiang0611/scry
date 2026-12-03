import type { ProviderId } from '../../shared/provider'
import type { RuntimeProvider } from '../../shared/runtime'
import { AgentRuntimeError } from '../run-outcome'
import { PerformanceTrace } from '../performance-timing'
import { recoverTraceTurnProgress } from '../trace-turn-progress'

type RecoveryDeps = {
  userDataDir: string
  startPerf: PerformanceTrace
}

export async function prepareRunRecovery(input: {
  cwd: string | undefined
  providerId: ProviderId
  runtimeProvider: RuntimeProvider
  resume: string | undefined
  isLiveManagedRun: (candidate: string | undefined, nativeIdentity?: { provider: ProviderId; sessionId: string; providerTurnId?: string }) => boolean
}, deps: RecoveryDeps) {
  const traceProgressRecovery = input.cwd
    ? await recoverTraceTurnProgress(deps.userDataDir, {
      cwd: input.cwd,
      providerId: input.providerId,
      ...(input.resume ? { sessionId: input.resume } : {}),
      isLiveManagedRun: input.isLiveManagedRun
    })
    : { recovered: 0, pending: 0, errors: [] }
  deps.startPerf.mark('trace_progress_recovery_ready', { recovered: traceProgressRecovery.recovered })
  if (traceProgressRecovery.pending > 0) {
    throw new AgentRuntimeError(`Scry trace 仍有 ${traceProgressRecovery.pending} 轮待恢复`, {
      provider: input.runtimeProvider,
      stage: 'frontdoor',
      cwd: input.cwd,
      nextAction: '保留 Scry userData/trace-turn-progress，修复 archive 写入后重试'
    })
  }
  return { recoveredTurns: traceProgressRecovery.recovered }
}