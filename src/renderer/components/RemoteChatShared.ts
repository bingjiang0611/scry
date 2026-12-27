import type { AgentPermissionMode, AgentRunControlCatalog, AgentRunControls } from '@shared/runtime'
import type { DesktopRemoteContext, DesktopRemoteIntent, RemoteProviderRef } from '@shared/desktop-remote'
import { REMOTE_ACCESS_COPY, REMOTE_SESSION_COPY } from '../constants/copy'
import { REMOTE_PROJECT_CHAT_COPY } from '../constants/remote-project-chat-copy'
import { PROJECT_CHAT_COPY } from '../constants/project-chat-copy'

export const POLL_MS = 250
export const TRACE_REFRESH_FLOOR_MS = 1_000
export const QUIET_POLL_MAX_MS = 5000

export function keepIfEqual<T>(next: T): (current: T) => T {
  return (current) => current === next || JSON.stringify(current) === JSON.stringify(next) ? current : next
}

export function intentMatches(intent: DesktopRemoteIntent, context: DesktopRemoteContext): boolean {
  if (!intent?.context || !context) return false
  if (intent.context.projectChat?.rootId !== context.projectChat?.rootId ||
      intent.context.projectChat?.conversationId !== context.projectChat?.conversationId) return false
  return intent.context.cwd === context.cwd && intent.context.providerId === context.providerId &&
    (intent.context.agentProfileId ?? '') === (context.agentProfileId ?? '') && (intent.context.externalSessionId ?? '') === (context.externalSessionId ?? '')
}

export function remoteDraftKey(connectionId: string, cwd: string, externalSessionId?: string, project?: DesktopRemoteContext['projectChat']): string {
  if (project) return JSON.stringify(['remote-project', connectionId, cwd, project.rootId, project.conversationId])
  return JSON.stringify(['remote', connectionId, cwd, externalSessionId ?? 'new'])
}

export function remoteAgentId(provider: Pick<RemoteProviderRef, 'id' | 'agentProfileId'>): string {
  // Registered profile ids already carry their Provider prefix (for example
  // `rotom:default`). Keep the registered identity instead of stacking a second prefix.
  if (!provider.agentProfileId) return provider.id
  return provider.agentProfileId.startsWith(`${provider.id}:`) ? provider.agentProfileId : `${provider.id}:${provider.agentProfileId}`
}

export function remotePermissionOption(option: { id: string; label: string; description?: string }, host: string): AgentRunControlCatalog['permissions'][number] {
  const label = option.label.replace(/^本机/, '')
  return {
    id: option.id as AgentPermissionMode,
    label: `${label} · ${host}`,
    description: option.id === 'full_access'
      ? `跳过审批；Agent 以 ${host} 上的用户权限运行`
      : option.description ?? `在 ${host} 上运行`
  }
}

export function remoteRunControlCatalog(provider: RemoteProviderRef | undefined, host: string): AgentRunControlCatalog {
  if (!provider) return { models: [], permissions: [] }
  return {
    models: (provider.models ?? []).map((model) => ({
      model: { id: model.id, ...(model.providerId ? { providerId: model.providerId } : {}) },
      label: model.label,
      ...(model.description ? { description: model.description } : {}),
      ...(model.isDefault ? { isDefault: true } : {}),
      efforts: model.efforts ?? provider.efforts ?? []
    })),
    permissions: (provider.permissions ?? []).map((option) => remotePermissionOption(option, host))
  }
}

export function remoteControlsValid(provider: RemoteProviderRef | undefined, controls: AgentRunControls): boolean {
  if (!provider?.available) return false
  const model = controls.model
    ? provider.models?.find((option) => option.id === controls.model?.id && option.providerId === controls.model?.providerId)
    : provider.models?.find((option) => option.id === provider.modelId || option.isDefault)
  if (controls.model && !model) return false
  if (controls.effort && !(model?.efforts ?? provider.efforts ?? []).some((option) => option.id === controls.effort)) return false
  return provider.permissions?.length
    ? provider.permissions.some((option) => option.id === controls.permissionMode)
    : controls.permissionMode === 'default'
}

export function errorText(error: unknown, host?: string): string {
  const message = REMOTE_ACCESS_COPY.errorText(error)
  if (message.includes('desktop_protocol_host_older')) return REMOTE_SESSION_COPY.protocolHostOlder(host ?? '远端主机')
  if (message.includes('desktop_protocol_client_older')) return REMOTE_SESSION_COPY.protocolClientOlder
  if (message.includes('desktop_protocol_mismatch') || message.includes('desktop_protocol_missing')) return REMOTE_SESSION_COPY.protocolMismatch
  return message.includes('desktop_session_operation_unknown') ? REMOTE_SESSION_COPY.operationUnknown : message
}

export function projectSubmitError(error: unknown): string {
  const message = errorText(error)
  if (message.endsWith('session_run_active')) return REMOTE_PROJECT_CHAT_COPY.busy
  if (message === 'capacity_exceeded' || message.endsWith('desktop_remote_capacity_exceeded')) return REMOTE_PROJECT_CHAT_COPY.capacity
  if (message.endsWith('provider_authenticating')) return REMOTE_PROJECT_CHAT_COPY.signingIn
  if (/(?:command|intent)_payload_conflict$/.test(message)) return REMOTE_PROJECT_CHAT_COPY.changedMessage
  if (/(?:unknown_op|unsupported_op|project_chat_unavailable|invalid_request)$/.test(message)) return PROJECT_CHAT_COPY.unsupported
  if (/(?:invalid_project_chat_target|orchestration_log_changed|execution_target_binding_changed|device_not_authorized)$/.test(message)) {
    return REMOTE_PROJECT_CHAT_COPY.stale
  }
  return message
}

export function followedLiveRunId(live: { scryRunId?: string } | null | undefined): string | undefined {
  return live?.scryRunId
}

export function needsTraceRead(state: { shownRunId?: string; runId: string; lastReadAt: number; now: number }): boolean {
  if (state.shownRunId !== state.runId) return true
  return state.now - state.lastReadAt >= TRACE_REFRESH_FLOOR_MS
}
