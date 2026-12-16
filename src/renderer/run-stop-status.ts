import type { AgentStopState } from '@shared/runtime'
import { RUN_STOP_COPY } from './constants/copy'
import type { TraceEvent } from '@shared/trace'

export function providerHasEnded(items: readonly TraceEvent[]): boolean {
  return items.some((event) => event.kind === 'harness' && event.stage === 'runtime:provider_ended')
}

export interface RunStopStatus {
  tone: 'running' | 'stopping' | 'unsettled' | 'finalizing'
  label: string
  hint: string
  providerSettled: boolean
}

export type StopRequest =
  | { runId: string; status: 'sending' }
  | { runId: string; status: 'failed'; reason: string }

const RUNNING: RunStopStatus = {
  tone: 'running',
  label: '运行中',
  hint: '可继续输入，新消息将加入队列',
  providerSettled: false
}

/** A surface that refuses to queue must not promise that typing joins a queue it will not join. */
const RUNNING_NO_QUEUE: RunStopStatus = {
  ...RUNNING,
  hint: '本轮运行中；结束后可继续输入'
}

export function runStopStatus(state: AgentStopState | undefined, providerEnded = false, request?: StopRequest, queueWhileBusy = true): RunStopStatus {
  const running = queueWhileBusy ? RUNNING : RUNNING_NO_QUEUE
  if (providerEnded) return {
    tone: 'finalizing',
    label: '记录收口中',
    hint: queueWhileBusy
      ? 'Provider 已结束，正在保存文件差异与记录；新消息继续排队'
      : 'Provider 已结束，正在保存文件差异与记录；收口后可继续输入',
    providerSettled: true
  }
  if (!state) {
    if (request?.status === 'sending') return {
      tone: 'stopping', label: RUN_STOP_COPY.requesting.label, hint: RUN_STOP_COPY.requesting.hint, providerSettled: false
    }
    if (request?.status === 'failed') return {
      tone: 'unsettled', label: RUN_STOP_COPY.requestFailed.label, hint: RUN_STOP_COPY.requestFailed.hint(request.reason), providerSettled: false
    }
    return running
  }
  switch (state.phase) {
    case 'interrupt_requested':
      return {
        tone: 'stopping',
        label: '停止中',
        hint: `已请求 ${state.providerId} 取消当前轮次，等待 Provider 收口`,
        providerSettled: false
      }
    case 'interrupt_request_failed':
      return {
        tone: 'unsettled',
        label: RUN_STOP_COPY.interruptRequestFailed.label,
        hint: RUN_STOP_COPY.interruptRequestFailed.hint(state.providerId),
        providerSettled: false
      }
    case 'force_kill_requested':
      return {
        tone: 'stopping',
        label: '强制终止中',
        hint: `${state.providerId} 未在 ${Math.round(state.window.gracefulMs / 1000)}s 内响应取消，已发出强制终止`,
        providerSettled: false
      }
    case 'no_safe_force_kill': {
      const failed = state.forceKillBlockReason === 'force_kill_failed'
      const reason = state.forceKillBlockReason === 'shared_transport'
        ? '它的运行通道由多个并发轮次共用，强制终止会连带杀掉无关轮次'
        : failed
          ? '强制终止调用失败，不能声称已经终止 Provider'
          : 'Provider 运行句柄或硬杀范围尚不可确认，无法安全发出强制终止'
      const outcome = failed ? 'Scry 无法确认强制终止已生效' : 'Scry 没有发出强制终止'
      return {
        tone: 'unsettled',
        label: 'Provider 未确认终止',
        hint: `${state.providerId} 未在 ${Math.round(state.window.gracefulMs / 1000)}s 内响应取消；${reason}，因此${outcome}。该轮次可能还在后台运行，用量与文件足迹尚未收敛。新消息会先进队列，等这一轮真正收口后再发送`,
        providerSettled: false
      }
    }
    case 'provider_unsettled':
      return {
        tone: 'unsettled',
        label: 'Provider 未确认终止',
        hint: `强制终止已发出，但 ${state.providerId} 仍未上报终态；该轮次可能还在后台运行，用量与文件足迹尚未收敛。新消息会先进队列，等这一轮真正收口后再发送`,
        providerSettled: false
      }
    case 'settled':
      return { ...running, providerSettled: true }
  }
}
