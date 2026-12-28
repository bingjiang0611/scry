import { createHash } from 'node:crypto'
import { isProjectChatHistoryQuery, isProjectChatQuery, isProjectChatTarget } from '../../shared/project-chat'
import type { DesktopMobileTargetSubmit, ExecutionTargetRef } from '../../shared/desktop-remote'
import { parseSubscribeFrame } from './subscribe-frame'
import { parseRemoteWorkspaceQuery } from './remote-workspace'
import { parseRemoteFileDownloadQuery } from './remote-file-download'
import { historyProfileSelection, historyScopeSelection } from './remote-gateway'
import { claimModeOf } from '../../host-runtime/orchestration/dispatch-mode'
export { executionTargetError } from './execution-target-error'

const HASH = /^[a-f0-9]{64}$/
const MAX_TARGET_ID = 300
const MAX_FRAME = 1_310_720
// History snapshots are the signed source-version token
// `<archive>:<transcript>:<0|1>:<active>:<native>:<signature>` = 294 chars, so a
// 256-byte bound rejected every real turns page forwarded to an execution target.
const MAX_HISTORY_SNAPSHOT = 512
const OPS = new Set([
  'projects', 'projectAction', 'directories', 'directoriesPage', 'providers', 'commands', 'sessions', 'sessionsPage', 'sessionAction', 'sessionDelete',
  'desktop', 'toolPanel',
  'workspace', 'fileDownload', 'history', 'historyPage', 'historyPreview', 'historyVersion', 'historyTurnsPage',
  'subscribe', 'submit', 'submitAtLog', 'projectChat', 'projectHistory', 'projectSubmit', 'intentStatusAtLog', 'output', 'answerQuestion', 'stop'
])

type DesktopTargetClient = {
  executionTargets(): Promise<ExecutionTargetRef[]>
  mobileRequest(target: { id: string; binding: string }, request: Record<string, unknown>, authorizePeer?: () => void, signal?: AbortSignal): Promise<unknown>
  mobileSubmit(input: DesktopMobileTargetSubmit & { authorizePeer?: () => void }): Promise<unknown>
  mobileIntentStatus(input: { target: { id: string; binding: string }; phonePeerFingerprint: string; phoneIntentId: string; knownLogId?: string; authorizePeer?: () => void }): Promise<unknown>
}

export interface ExecutionTargetEnvelope {
  op: 'target'
  target: { id: string; binding: string }
  request: Record<string, unknown>
}

function fail(code: string): never { throw new Error(code) }
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
function text(value: unknown, max: number): value is string { return typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\0') }
function integer(value: unknown): value is number { return Number.isSafeInteger(value) }

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (record(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`
  return JSON.stringify(value)
}

export function executionTargetPayloadHash(request: Record<string, unknown>): string {
  return createHash('sha256').update(canonical(request)).digest('hex')
}

function exact(value: Record<string, unknown>, keys: string[]): void {
  const allowed = new Set(keys)
  if (Object.keys(value).some((key) => !allowed.has(key))) fail('invalid_target_request')
}

function validateWorkspaceQuery(value: unknown): void {
  if (!record(value) || typeof value.action !== 'string') fail('invalid_target_request')
  const keys = value.action === 'list' ? ['action', 'cwd', 'path', 'cursor']
    : value.action === 'file' ? ['action', 'cwd', 'path', 'offset', 'snapshot']
      : value.action === 'diff' ? ['action', 'cwd']
        : value.action === 'status' ? ['action', 'cwd', 'providerId', 'externalSessionId', 'agentProfileId'] : []
  if (keys.length === 0) fail('invalid_target_request')
  exact(value, keys)
  // Reuse the mobile read-only contract, including path="" for the workspace
  // root. Never substitute the broader desktop directory-selection parser.
  parseRemoteWorkspaceQuery(value)
}

function validateProjectAction(value: Record<string, unknown>): void {
  if (!text(value.cwd, 16_384) || !record(value.action)) fail('invalid_target_request')
  const action = value.action
  if (action.kind === 'rename') {
    exact(action, ['kind', 'name'])
    const name = action.name
    if (typeof name !== 'string' || name.includes('\0') || name.trim().length === 0 || name.trim().length > 120) fail('invalid_target_request')
  } else if (action.kind === 'pin') {
    exact(action, ['kind', 'pinned'])
    if (typeof action.pinned !== 'boolean') fail('invalid_target_request')
  } else if (action.kind === 'remove') {
    exact(action, ['kind'])
  } else fail('invalid_target_request')
}

function validateSessionAction(value: Record<string, unknown>): void {
  if (!record(value.context)) fail('invalid_target_request')
  const context = value.context
  exact(context, ['cwd', 'providerId', 'externalSessionId', 'agentProfileId'])
  if (!text(context.cwd, 16_384) || !text(context.providerId, 256) || !text(context.externalSessionId, 256) ||
      context.agentProfileId !== undefined && !text(context.agentProfileId, 256)) fail('invalid_target_request')
  if (!record(value.action)) fail('invalid_target_request')
  const action = value.action
  if (action.kind === 'rename') {
    exact(action, ['kind', 'title'])
    if (typeof action.title !== 'string' || action.title.length > 256 || action.title.includes('\0')) fail('invalid_target_request')
  } else if (action.kind === 'pin') {
    exact(action, ['kind', 'pinned'])
    if (typeof action.pinned !== 'boolean') fail('invalid_target_request')
  } else if (action.kind === 'archive') {
    exact(action, ['kind', 'archived'])
    if (typeof action.archived !== 'boolean') fail('invalid_target_request')
  } else fail('invalid_target_request')
}

function validateSessionDelete(value: Record<string, unknown>): void {
  if (!record(value.request)) fail('invalid_target_request')
  const request = value.request
  exact(request, ['providerId', 'cwd', 'externalSessionId', 'agentProfileId', 'confirmed'])
  if (!text(request.providerId, 256) || !text(request.cwd, 16_384) || !text(request.externalSessionId, 256) ||
      request.agentProfileId !== undefined && !text(request.agentProfileId, 256) || request.confirmed !== true) fail('invalid_target_request')
}

function validateProviders(value: Record<string, unknown>): void {
  const detail = value.detail
  if (detail !== undefined && detail !== 'metadata' && detail !== 'selected') fail('invalid_target_request')
  if (value.providerId !== undefined && !text(value.providerId, 256)) fail('invalid_target_request')
  if (value.cwd !== undefined && !text(value.cwd, 16_384)) fail('invalid_target_request')
  if (value.agentProfileId !== undefined && !text(value.agentProfileId, 256)) fail('invalid_target_request')
  if (detail === 'selected' && (value.providerId === undefined || value.cwd === undefined)) fail('invalid_target_request')
}

function validateToolPanel(value: Record<string, unknown>): void {
  const kind = value.kind
  if (kind !== 'analytics' && kind !== 'llmPerformance' && kind !== 'mcpTrust') fail('invalid_target_request')
  if (value.rangeDays !== undefined) {
    if (kind !== 'analytics' || !integer(value.rangeDays) || ![7, 30, 90].includes(value.rangeDays)) fail('invalid_target_request')
  }
  if (value.providerId !== undefined && !text(value.providerId, 256)) fail('invalid_target_request')
  if (kind === 'mcpTrust' && !text(value.providerId, 256)) fail('invalid_target_request')
}

function validateDesktop(value: Record<string, unknown>): void {
  if (!record(value.query)) fail('invalid_target_request')
  exact(value.query, ['kind'])
  if (value.query.kind !== 'info') fail('invalid_target_request')
}

function parseRequest(value: unknown): Record<string, unknown> {
  if (!record(value) || typeof value.op !== 'string' || !OPS.has(value.op)) fail('invalid_target_request')
  const op = value.op
  if (op === 'subscribe') {
    const subscribe = parseSubscribeFrame(value, 'target')
    if (!subscribe) fail('invalid_target_request')
    return { op, ...subscribe }
  }
  const keys: Record<string, string[]> = {
    projects: ['op'], providers: ['op', 'detail', 'providerId', 'cwd', 'agentProfileId'], sessions: ['op'],
    directories: ['op', 'path'], directoriesPage: ['op', 'path', 'cursor', 'limit', 'snapshot'],
    commands: ['op', 'providerId', 'cwd', 'agentProfileId'], sessionsPage: ['op', 'includeArchived', 'known', 'cursor', 'limit', 'snapshot'],
    desktop: ['op', 'query'], toolPanel: ['op', 'kind', 'rangeDays', 'providerId'],
    workspace: ['op', 'query'], fileDownload: ['op', 'query'], projectAction: ['op', 'cwd', 'action'], sessionAction: ['op', 'context', 'action'],
    sessionDelete: ['op', 'request'],
    history: ['op', 'historyScope', 'providerId', 'cwd', 'externalSessionId', 'agentProfileId'],
    historyPage: ['op', 'historyScope', 'providerId', 'cwd', 'externalSessionId', 'agentProfileId', 'cursor', 'limit', 'snapshot', 'encoding'],
    historyPreview: ['op', 'historyScope', 'providerId', 'cwd', 'externalSessionId', 'agentProfileId'], historyVersion: ['op', 'historyScope', 'providerId', 'cwd', 'externalSessionId', 'agentProfileId'],
    historyTurnsPage: ['op', 'historyScope', 'providerId', 'cwd', 'externalSessionId', 'agentProfileId', 'before', 'limit', 'snapshot', 'includeBackground'],
    submit: ['op', 'intentId', 'detail', 'knownLogId', 'mode'], submitAtLog: ['op', 'intentId', 'detail', 'knownLogId', 'mode'],
    projectChat: ['op', 'cwd', 'rootId'], projectHistory: ['op', 'cwd', 'rootId', 'conversationId', 'before'],
    projectSubmit: ['op', 'intentId', 'detail', 'knownLogId', 'mode'],
    intentStatusAtLog: ['op', 'intentId', 'knownLogId'], output: ['op', 'runId', 'cursor'],
    answerQuestion: ['op', 'runId', 'answerId', 'response'], stop: ['op', 'runId']
  }
  exact(value, keys[op]!)
  if (op === 'projectChat' || op === 'projectHistory') {
    const { op: _operation, ...query } = value
    if (!(op === 'projectChat' ? isProjectChatQuery(query) : isProjectChatHistoryQuery(query))) fail('invalid_target_request')
  }
  if (op === 'submitAtLog' && !text(value.knownLogId, 128)) fail('invalid_target_request')
  if (op === 'directories' && value.path !== undefined && !text(value.path, 4096)) fail('invalid_target_request')
  if (op === 'directoriesPage') {
    if (value.path !== undefined && !text(value.path, 4096) || value.cursor !== undefined && (!integer(value.cursor) || value.cursor < 0) ||
        value.limit !== undefined && (!integer(value.limit) || value.limit < 1 || value.limit > 100) || value.snapshot !== undefined && !text(value.snapshot, 256)) fail('invalid_target_request')
  }
  if (op === 'commands' && (!text(value.providerId, 256) || !text(value.cwd, 16_384) || value.agentProfileId !== undefined && !text(value.agentProfileId, 256))) fail('invalid_target_request')
  if (op === 'providers') validateProviders(value)
  if (op === 'desktop') validateDesktop(value)
  if (op === 'toolPanel') validateToolPanel(value)
  if (op === 'sessionsPage') {
    if (value.includeArchived !== undefined && typeof value.includeArchived !== 'boolean' || value.cursor !== undefined && (!integer(value.cursor) || value.cursor < 0) ||
        value.limit !== undefined && (!integer(value.limit) || value.limit < 1 || value.limit > 100) || value.snapshot !== undefined && !text(value.snapshot, 256) ||
        value.known !== undefined && (typeof value.known !== 'string' || !/^[a-f0-9]{64}$/.test(value.known))) fail('invalid_target_request')
    if (value.known !== undefined && ((value.cursor !== undefined && value.cursor !== 0) || value.snapshot !== undefined)) fail('invalid_target_request')
  }
  if (['history', 'historyPage', 'historyPreview', 'historyVersion', 'historyTurnsPage'].includes(op) && (!text(value.providerId, 256) || !text(value.cwd, 16_384) || !text(value.externalSessionId, 256))) fail('invalid_target_request')
  if (op === 'historyPage' && (value.cursor !== undefined && (!integer(value.cursor) || value.cursor < 0) || value.limit !== undefined && (!integer(value.limit) || value.limit < 1 || value.limit > 256 * 1024) ||
      value.snapshot !== undefined && !text(value.snapshot, MAX_HISTORY_SNAPSHOT) || value.encoding !== undefined && value.encoding !== 'deflate')) fail('invalid_target_request')
  if (op === 'historyTurnsPage' && (value.before !== undefined && (!integer(value.before) || value.before < 0) || value.limit !== undefined && (!integer(value.limit) || value.limit < 1 || value.limit > 100) ||
      value.snapshot !== undefined && !text(value.snapshot, MAX_HISTORY_SNAPSHOT) || value.includeBackground !== undefined && typeof value.includeBackground !== 'boolean')) fail('invalid_target_request')
  if ((op === 'submit' || op === 'submitAtLog' || op === 'projectSubmit') && (!text(value.intentId, 128) || !text(value.detail, MAX_FRAME) ||
      value.knownLogId !== undefined && !text(value.knownLogId, 128) || claimModeOf(value.mode) === 'invalid')) fail('invalid_target_request')
  if (op === 'intentStatusAtLog' && (!text(value.intentId, 128) || value.knownLogId !== undefined && !text(value.knownLogId, 128))) fail('invalid_target_request')
  if (['output', 'stop'].includes(op) && !text(value.runId, 128)) fail('invalid_target_request')
  if (op === 'output' && (!integer(value.cursor) || value.cursor < 0)) fail('invalid_target_request')
  if (op === 'answerQuestion' && (!text(value.runId, 128) || !text(value.answerId, 128) || !record(value.response))) fail('invalid_target_request')
  if (op === 'projectAction') validateProjectAction(value)
  if (op === 'sessionAction') validateSessionAction(value)
  if (op === 'sessionDelete') validateSessionDelete(value)
  if (op.startsWith('history')) {
    // A legacy forwarded request with an explicit Profile remains strict;
    // session display must opt in explicitly so an old host cannot be mistaken
    // for the mixed-provenance protocol.
    try {
      const scope = historyScopeSelection(value).historyScope ?? 'profile'
      if (scope === 'profile') historyProfileSelection(value, true)
      else historyProfileSelection(value)
    } catch { fail('invalid_target_request') }
  }
  if (op === 'workspace') validateWorkspaceQuery(value.query)
  if (op === 'fileDownload') parseRemoteFileDownloadQuery(value.query)
  if (op === 'submit' || op === 'submitAtLog' || op === 'projectSubmit') {
    let routing: unknown
    try { routing = JSON.parse(value.detail as string) } catch { fail('invalid_target_request') }
    if (!record(routing)) fail('invalid_target_request')
    if (op === 'projectSubmit' ? !isProjectChatTarget(routing.projectChat) : routing.projectChat !== undefined) fail('invalid_target_request')
    // Swift JSONEncoder key order can differ after restart. Both the durable
    // hash and downstream ledger must see the same bytes for the same payload.
    return { ...structuredClone(value), detail: canonical(routing) }
  }
  return structuredClone(value)
}

export class ExecutionTargetRouter {
  readonly #authorizePeer: (peer: string) => void
  readonly #client: () => DesktopTargetClient
  readonly #gateway: { hostId: string; label: string }

  constructor(options: { authorizePeer(peer: string): void; client: DesktopTargetClient | (() => DesktopTargetClient); gateway: { hostId: string; label: string } }) {
    this.#authorizePeer = options.authorizePeer
    const client = options.client
    this.#client = typeof client === 'function' ? () => client() : () => client
    this.#gateway = options.gateway
  }

  async discovery(peer: string): Promise<{ executionTargets: { version: 1; gateway: { hostId: string; label: string }; targets: ExecutionTargetRef[] } }> {
    this.#authorizePeer(peer)
    const targets = await this.#client().executionTargets()
    this.#authorizePeer(peer)
    if (targets.length > 32) fail('execution_target_capacity_exceeded')
    return { executionTargets: { version: 1, gateway: this.#gateway, targets } }
  }

  async dispatch(peer: string, envelope: unknown, connectionSignal?: AbortSignal): Promise<Record<string, unknown>> {
    this.#authorizePeer(peer)
    if (!record(envelope) || envelope.op !== 'target' || !record(envelope.target) || !text(envelope.target.id, MAX_TARGET_ID) || !HASH.test(String(envelope.target.binding))) fail('invalid_target')
    exact(envelope, ['op', 'target', 'request'])
    exact(envelope.target, ['id', 'binding'])
    const target = { id: envelope.target.id, binding: envelope.target.binding as string }
    const request = parseRequest(envelope.request)
    const op = request.op as string
    if (op === 'subscribe') {
      request.subscriptionId = createHash('sha256').update(peer).update(target.binding).digest('hex').slice(0, 32)
    }
    let response: unknown
    if (op === 'submit' || op === 'submitAtLog' || op === 'projectSubmit') {
      response = await this.#client().mobileSubmit({ target, phonePeerFingerprint: peer, phoneIntentId: request.intentId as string, payloadHash: executionTargetPayloadHash(request), request, authorizePeer: () => this.#authorizePeer(peer) })
    } else if (op === 'intentStatusAtLog') {
      response = await this.#client().mobileIntentStatus({ target, phonePeerFingerprint: peer, phoneIntentId: request.intentId as string,
        ...(typeof request.knownLogId === 'string' ? { knownLogId: request.knownLogId } : {}), authorizePeer: () => this.#authorizePeer(peer) })
    } else {
      const authorize = () => this.#authorizePeer(peer)
      response = op === 'subscribe' && connectionSignal
        ? await this.#client().mobileRequest(target, request, authorize, connectionSignal)
        : await this.#client().mobileRequest(target, request, authorize)
    }
    this.#authorizePeer(peer)
    if (!record(response)) fail('invalid_target_response')
    const { executionTarget: _existing, ...body } = response
    return { ...body, executionTarget: target }
  }
}
