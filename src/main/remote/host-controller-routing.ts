// Parsing and bounds for device intent details. A malformed or oversized detail is
// denied before any Provider run. Split from host-controller.ts by responsibility.
import { isAbsolute, normalize } from 'node:path'
import { RemoteRunDenied } from './remote-run-policy'
import { isProjectChatTarget } from '../../shared/project-chat'
import { isProviderId } from '../../shared/provider'
import { decodedBase64ByteLength, isAgentPermissionMode, isSupportedImageMimeType, MODEL_VALUE_MAX_CHARS } from '../../shared/runtime'
import { isPiAgentProfileId, isRotomAgentProfileId, normalizeAgentStartRequest, runtimeProviderForAgentId } from '../../shared/runtime-provider'
import type { AgentStartRequest } from '../../shared/runtime'
import type { WorkspaceStartSelection } from '../../shared/workspace-selection'
import { parseWorkspaceStartSelection } from '../../shared/workspace-selection-input'
import { DESKTOP_ATTACHMENT_MAX_COUNT, DESKTOP_ATTACHMENT_MAX_TOTAL_BYTES, DESKTOP_ATTACHMENT_MAX_BYTES, MAX_REMOTE_DETAIL_CHARS } from './desktop-attachments'
export { MAX_REMOTE_DETAIL_CHARS }
import type { RemoteIntentAttachment, RemoteIntentRouting } from './host-controller-types'

export const REMOTE_RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
// Mac UI run ids (`run-<base36 time>-<seq>`); never ledger-backed.
export const MAC_RUN_ID = /^run-[0-9a-z]{1,16}-[0-9]{1,12}$/
export const MAX_REMOTE_PROMPT_CHARS = 128_000
export const MAX_REMOTE_ATTACHMENT_BYTES = 512 * 1024
export const MAX_REMOTE_ATTACHMENTS_TOTAL_BYTES = 700 * 1024
export const ATTACHMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
export const SHA256 = /^[a-f0-9]{64}$/

function parseAttachments(value: unknown, local: boolean): RemoteIntentAttachment[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > DESKTOP_ATTACHMENT_MAX_COUNT) throw new RemoteRunDenied('invalid_target')
  let total = 0
  return value.map((raw) => {
    if (!raw || typeof raw !== 'object') throw new RemoteRunDenied('invalid_target')
    const item = raw as Record<string, unknown>
    if (item.kind !== 'image' && item.kind !== 'text') throw new RemoteRunDenied('invalid_target')
    if (typeof item.name !== 'string' || item.name.length === 0 || item.name.length > 160 || /[\u0000-\u001f]/.test(item.name)) {
      throw new RemoteRunDenied('invalid_target')
    }
    if (typeof item.mimeType !== 'string' || item.mimeType.length === 0 || item.mimeType.length > 100 || typeof item.dataBase64 !== 'string') {
      throw new RemoteRunDenied('invalid_target')
    }
    const reference = item.attachmentId !== undefined
    if (reference) {
      if (item.kind !== 'image' || !isSupportedImageMimeType(item.mimeType) || typeof item.attachmentId !== 'string' || !ATTACHMENT_ID.test(item.attachmentId) || item.dataBase64 !== '' || !SHA256.test(String(item.sha256)) || !Number.isSafeInteger(item.size) || Number(item.size) < 1 || Number(item.size) > DESKTOP_ATTACHMENT_MAX_BYTES || !Number.isSafeInteger(item.index) || Number(item.index) < 0 || !Number.isSafeInteger(item.totalCount) || Number(item.totalCount) < 1 || Number(item.totalCount) > DESKTOP_ATTACHMENT_MAX_COUNT || Number(item.index) >= Number(item.totalCount) || typeof item.intentId !== 'string' || !ATTACHMENT_ID.test(item.intentId)) throw new RemoteRunDenied('invalid_target')
      total += item.size as number
      if (total > DESKTOP_ATTACHMENT_MAX_TOTAL_BYTES) throw new RemoteRunDenied('invalid_target')
      return { kind: 'image', name: item.name, mimeType: item.mimeType, dataBase64: '', size: item.size as number, attachmentId: item.attachmentId, sha256: item.sha256 as string, index: item.index as number, totalCount: item.totalCount as number, intentId: item.intentId }
    }
    const bytes = decodedBase64ByteLength(item.dataBase64)
    // The verified local App is bounded by the full intent detail limit. The
    // smaller inline limits apply only to paired devices, which can upload chunks.
    if (bytes == null || item.size !== bytes || (!local && bytes > MAX_REMOTE_ATTACHMENT_BYTES)) throw new RemoteRunDenied('invalid_target')
    if (item.kind === 'image' && !isSupportedImageMimeType(item.mimeType)) throw new RemoteRunDenied('invalid_target')
    if (item.kind === 'text') {
      if (!item.mimeType.startsWith('text/') && item.mimeType !== 'application/json' && item.mimeType !== 'application/xml') {
        throw new RemoteRunDenied('invalid_target')
      }
      try { new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(item.dataBase64, 'base64')) }
      catch { throw new RemoteRunDenied('invalid_target') }
    }
    total += bytes
    if (!local && total > MAX_REMOTE_ATTACHMENTS_TOTAL_BYTES) throw new RemoteRunDenied('invalid_target')
    return { kind: item.kind, name: item.name, mimeType: item.mimeType, dataBase64: item.dataBase64, size: bytes }
  })
}

export function stampAttachmentPeer(peer: string, detail: string | undefined): {
  detail: string | undefined; referenced: boolean; project?: true
} {
  if (typeof detail !== 'string') return { detail, referenced: false }
  try {
    const value = JSON.parse(detail) as Record<string, unknown>
    const attachments = value && Array.isArray(value.attachments) ? value.attachments : []
    const project = value?.projectChat === undefined ? {} : { project: true as const }
    if (!attachments.some((item) => item && typeof item === 'object' && 'attachmentId' in item)) return { detail, referenced: false, ...project }
    return { detail: JSON.stringify({ ...value, attachmentPeer: peer }), referenced: true, ...project }
  } catch { return { detail, referenced: false } }
}

const CONVERSATION_ID = /^[A-Za-z0-9._:-]{1,128}$/

const PROJECT_FIELDS = new Set([
  'projectChat', 'providerId', 'agentProfileId', 'cwd', 'prompt', 'modelId', 'modelProviderId',
  'effort', 'permissionMode', 'runtimeProvider', 'attachments', 'attachmentPeer'
])

function parseProjectChat(routing: Record<string, unknown>, cwd: string, local: boolean): RemoteIntentRouting['projectChat'] {
  if (routing.projectChat === undefined) return
  if (local || !isProjectChatTarget(routing.projectChat) || Object.keys(routing).some(key => !PROJECT_FIELDS.has(key)) ||
      !isAbsolute(cwd) || cwd.includes('\0') || cwd.length > 16_384 || normalize(cwd) !== cwd ||
      (typeof routing.prompt === 'string' && routing.prompt.includes('\0')) ||
      [routing.modelId, routing.modelProviderId, routing.effort].some(value =>
        typeof value === 'string' && (value.trim() !== value || value.includes('\0'))) ||
      !isProviderId(routing.providerId) || (routing.modelProviderId !== undefined && routing.modelId === undefined) ||
      (routing.providerId === 'pi' ? !isPiAgentProfileId(routing.agentProfileId) :
        routing.providerId === 'rotom' ? !isRotomAgentProfileId(routing.agentProfileId) : routing.agentProfileId !== undefined)) {
    throw new RemoteRunDenied('invalid_target')
  }
  return routing.projectChat
}

/**
 * A conversation run (daemon mode `conversation:send`) names the turn whose launch the
 * daemon holds in memory. Only the App's own grant may carry it: a device naming one
 * would claim another client's prepared history and run id.
 */
function parseConversationMarker(value: unknown, local: boolean): RemoteIntentRouting['conversation'] {
  if (value === undefined) return undefined
  if (!local || !value || typeof value !== 'object' || Array.isArray(value)) throw new RemoteRunDenied('invalid_target')
  const marker = value as Record<string, unknown>
  if (Object.keys(marker).some((key) => key !== 'conversationId' && key !== 'runId' && key !== 'ordinal') ||
    typeof marker.conversationId !== 'string' || !CONVERSATION_ID.test(marker.conversationId) ||
    typeof marker.runId !== 'string' || !CONVERSATION_ID.test(marker.runId)) throw new RemoteRunDenied('invalid_target')
  if (marker.ordinal !== undefined && (typeof marker.ordinal !== 'number' || !Number.isSafeInteger(marker.ordinal) || marker.ordinal < 1)) {
    throw new RemoteRunDenied('invalid_target')
  }
  return {
    conversationId: marker.conversationId,
    runId: marker.runId,
    ...(typeof marker.ordinal === 'number' ? { ordinal: marker.ordinal } : {})
  }
}

function unnamedCwd(local: boolean): string {
  if (local) return ''
  throw new RemoteRunDenied('invalid_target')
}

/**
 * A verified local grant is for the App's own submits: the App may send into its current
 * workspace without naming a directory (an empty session, a brand-new project).
 * A device submit still must name one - there is no App-side current directory to
 * fall back to, and guessing one would grant a workspace the user never opened.
 */
export function parseRouting(detail: string | undefined, scope: 'local' | 'remote' = 'remote'): RemoteIntentRouting {
  const local = scope === 'local'
  if (typeof detail !== 'string' || detail.length === 0 || detail.length > MAX_REMOTE_DETAIL_CHARS) throw new RemoteRunDenied('invalid_target')
  let parsed: unknown
  try { parsed = JSON.parse(detail) } catch { throw new RemoteRunDenied('invalid_target') }
  if (!parsed || typeof parsed !== 'object') throw new RemoteRunDenied('invalid_target')
  const routing = parsed as Record<string, unknown>
  if (typeof routing.providerId !== 'string') throw new RemoteRunDenied('invalid_target')
  if (routing.cwd !== undefined && typeof routing.cwd !== 'string') throw new RemoteRunDenied('invalid_target')
  const cwd = typeof routing.cwd === 'string' ? routing.cwd : unnamedCwd(local)
  if (routing.prompt !== undefined && (typeof routing.prompt !== 'string' || routing.prompt.length > MAX_REMOTE_PROMPT_CHARS)) {
    throw new RemoteRunDenied('invalid_target')
  }
  if (routing.modelId !== undefined && (typeof routing.modelId !== 'string' || routing.modelId.length === 0 || routing.modelId.length > MODEL_VALUE_MAX_CHARS)) {
    throw new RemoteRunDenied('invalid_target')
  }
  if (routing.modelProviderId !== undefined && (typeof routing.modelProviderId !== 'string' || routing.modelProviderId.length === 0 || routing.modelProviderId.length > MODEL_VALUE_MAX_CHARS)) {
    throw new RemoteRunDenied('invalid_target')
  }
  if (routing.effort !== undefined && (typeof routing.effort !== 'string' || routing.effort.length === 0 || routing.effort.length > 64)) {
    throw new RemoteRunDenied('invalid_target')
  }
  if (routing.permissionMode !== undefined && !isAgentPermissionMode(routing.permissionMode)) {
    throw new RemoteRunDenied('invalid_target')
  }
  if (routing.runtimeProvider !== undefined) {
    const expectedRuntime = runtimeProviderForAgentId(routing.providerId)
    if (typeof routing.runtimeProvider !== 'string' || routing.runtimeProvider.length === 0 || routing.runtimeProvider.length > 64 ||
        !expectedRuntime || routing.runtimeProvider !== expectedRuntime) {
      throw new RemoteRunDenied('invalid_target')
    }
  }
  if (routing.attachmentPeer !== undefined && (typeof routing.attachmentPeer !== 'string' || !SHA256.test(routing.attachmentPeer))) throw new RemoteRunDenied('invalid_target')
  // A fresh session in a prepared workspace (switch, new or existing worktree): the
  // selection is parsed here and prepared by the host under the ledger run's identity,
  // for a device and for the App alike. The App must name the source directory it
  // reviewed: a selection is only meaningful against the checkout it was made in.
  if (routing.workspace !== undefined && local && !cwd) throw new RemoteRunDenied('unsupported_local_request:workspace')
  let workspace: WorkspaceStartSelection | undefined
  try { if (routing.workspace !== undefined) workspace = parseWorkspaceStartSelection(routing.workspace) } catch { throw new RemoteRunDenied('invalid_target') }
  // Turn boundaries (edit-last-message fork / restart) do travel, but only from the
  // App, and through the App's own schema: the shared normalizer is the single place
  // that decides whether a boundary is trustworthy.
  const editing = routing.forkLastTurn !== undefined || routing.restartLastTurn !== undefined
  if (editing && (!local || workspace || routing.conversation !== undefined ||
    (routing.resume !== undefined && routing.resume !== routing.expectedExternalSessionId))) {
    throw new RemoteRunDenied('invalid_target')
  }
  const boundary = editing
    ? normalizeAgentStartRequest({
        prompt: typeof routing.prompt === 'string' ? routing.prompt : '',
        providerId: routing.providerId as AgentStartRequest['providerId'],
        ...(typeof routing.agentProfileId === 'string' ? { agentProfileId: routing.agentProfileId } : {}),
        ...(cwd ? { cwd } : {}),
        ...(routing.expectedExternalSessionId === undefined ? {} : { expectedExternalSessionId: routing.expectedExternalSessionId as string | null }),
        ...(routing.forkLastTurn === undefined ? {} : { forkLastTurn: routing.forkLastTurn as never }),
        ...(routing.restartLastTurn === undefined ? {} : { restartLastTurn: routing.restartLastTurn as never })
      })
    : undefined
  const conversation = parseConversationMarker(routing.conversation, local)
  const projectChat = parseProjectChat(routing, cwd, local)
  const attachments = parseAttachments(routing.attachments, local)
  if (routing.prompt !== undefined && typeof routing.prompt !== 'string') throw new RemoteRunDenied('invalid_target')
  if (routing.prompt === '' && attachments.length === 0) throw new RemoteRunDenied('invalid_target')
  if (projectChat && !attachments.length && !(typeof routing.prompt === 'string' && routing.prompt.trim())) {
    throw new RemoteRunDenied('invalid_target')
  }
  return {
    cwd,
    ...(projectChat ? { projectChat } : {}),
    providerId: routing.providerId,
    ...(typeof routing.agentProfileId === 'string' ? { agentProfileId: routing.agentProfileId } : {}),
    ...(typeof routing.prompt === 'string' ? { prompt: routing.prompt } : {}),
    ...(typeof routing.modelId === 'string' ? { modelId: routing.modelId } : {}),
    ...(typeof routing.modelProviderId === 'string' ? { modelProviderId: routing.modelProviderId } : {}),
    ...(typeof routing.effort === 'string' ? { effort: routing.effort } : {}),
    ...(isAgentPermissionMode(routing.permissionMode) ? { permissionMode: routing.permissionMode } : {}),
    ...(typeof routing.runtimeProvider === 'string' ? { runtimeProvider: routing.runtimeProvider } : {}),
    ...(workspace ? { workspace } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(typeof routing.resume === 'string' && routing.resume.length > 0 && routing.resume.length <= 128 ? { resume: routing.resume } : {}),
    ...(typeof routing.attachmentPeer === 'string' ? { attachmentPeer: routing.attachmentPeer } : {}),
    ...(conversation ? { conversation } : {}),
    ...(boundary?.forkLastTurn ? { forkLastTurn: boundary.forkLastTurn } : {}),
    ...(boundary?.restartLastTurn ? { restartLastTurn: boundary.restartLastTurn } : {}),
    ...(boundary && boundary.expectedExternalSessionId !== undefined && boundary.expectedExternalSessionId !== null
      ? { expectedExternalSessionId: boundary.expectedExternalSessionId }
      : {})
  }
}

// Device-visible failure detail for a run orphaned by a host restart. Its Provider
// outcome stays unknown; it is never re-run.
export const HOST_RESTARTED_DETAIL = 'host_restarted: Mac 上的 Scry 在这轮结束前重启，已无法观测它的结果；Provider 可能已部分执行，请在 Mac 上核对后再决定是否重发'
