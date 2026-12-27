import { randomUUID } from 'node:crypto'
import { uuidFromSha256 } from '../../host-runtime/orchestration/canonical-json'
import type { DesktopRemoteIntent, DesktopRemoteSubmit } from '../../shared/desktop-remote'
import { DesktopRemoteClientTrace } from './desktop-client-trace'
import { canonicalJson, fail, HASH, record, submitFailure, uuid, MAX_RECEIPTS, type EncryptedState } from './desktop-client-validation'
import { DESKTOP_ATTACHMENT_MAX_COUNT, DESKTOP_ATTACHMENT_MAX_TOTAL_BYTES, normalizeDesktopAttachment } from './desktop-attachments'
import { assertSubmit, contextFromDetail, isExplicitUnknownIntent, isPreDispatchRejection, targetBinding, workspaceFromDetail } from './desktop-client-intent-rules'

// The execution host retains the authoritative receipt. A terminal run can leave
// the gateway's active list before the phone has received its acknowledgement.
function forwardedIntentId(input: { target: { binding: string }; phonePeerFingerprint: string; phoneIntentId: string }) {
  return uuidFromSha256(['scry:forwarded-intent', input.target.binding, input.phonePeerFingerprint, input.phoneIntentId].join('\0'))
}

export class DesktopRemoteClientSession extends DesktopRemoteClientTrace {
  async intents(connectionIdValue: string): Promise<DesktopRemoteIntent[]> {
    const state = await this.state(); this.connection(state, connectionIdValue)
    return state.intents.filter((item) => item.connectionId === connectionIdValue).map((item) => structuredClone(item))
  }

  async executionTargets(): Promise<import('../../shared/desktop-remote').ExecutionTargetRef[]> {
    const state = await this.state()
    const targets = state.connections.filter((item) => !item.pending).map((item) => {
      const active = this.connectedHost(item.id)
      return {
        id: item.id, binding: targetBinding(item), hostId: item.hostId, label: item.label,
        state: active ? 'connected' as const : 'disconnected' as const,
        ...(active?.subscribe === 1 ? { subscribe: 1 as const } : {})
      }
    })
    if (targets.length > 32) fail('execution_target_capacity_exceeded')
    return targets
  }

  async mobileRequest(target: { id: string; binding: string }, request: Record<string, unknown>, authorizePeer?: () => void, signal?: AbortSignal): Promise<unknown> {
    const state = await this.state()
    const item = this.connection(state, target.id)
    if (item.pending || targetBinding(item) !== target.binding) fail('execution_target_binding_changed')
    const active = this.active.get(item.id)
    if (!active?.tunnel.alive) fail('desktop_not_connected')
    if (request.op === 'subscribe' && active.subscribe !== 1) fail('subscribe_unsupported')
    authorizePeer?.()
    const authorize = () => this.authorizeMobileTarget(state, target, authorizePeer)
    return ['stop', 'answerQuestion', 'projectAction', 'sessionAction', 'sessionDelete'].includes(String(request.op))
      ? this.write(item.id, request, authorize)
      : this.requestForConnection(item.id, request, authorize, request.op === 'subscribe' ? signal : undefined)
  }

  async mobileSubmit(input: import('../../shared/desktop-remote').DesktopMobileTargetSubmit & { authorizePeer?: () => void }): Promise<unknown> {
    // Serialize registration as well as transmission. A concurrent duplicate
    // must not send the in-memory receipt before its first disk save finishes.
    return this.serializeWrite(input.target.id, async () => {
      const state = await this.state()
      const item = this.connection(state, input.target.id)
      const authorize = () => this.authorizeMobileTarget(state, input.target, input.authorizePeer)
      authorize()
      if (!HASH.test(input.phonePeerFingerprint) || !uuid(input.phoneIntentId) || !HASH.test(input.target.binding) || !HASH.test(input.payloadHash)) fail('invalid_submit')
      if ((input.request.op !== 'submit' && input.request.op !== 'submitAtLog' && input.request.op !== 'projectSubmit') || typeof input.request.detail !== 'string') fail('invalid_submit')
      const requestContext = contextFromDetail(input.request.detail, input.request.op === 'projectSubmit')
      const workspace = workspaceFromDetail(input.request.detail)
      const existing = state.intents.find((receipt) => receipt.connectionId === item.id && receipt.origin?.phonePeerFingerprint === input.phonePeerFingerprint &&
        receipt.origin.phoneIntentId === input.phoneIntentId && receipt.origin.targetBinding === input.target.binding)
      if (existing?.origin?.payloadHash !== undefined && existing.origin.payloadHash !== input.payloadHash) fail('intent_payload_conflict')
      if (existing?.runId && existing.status === 'recorded') return { runId: existing.runId, status: 'duplicate' }
      const active = this.active.get(item.id)
      if (!active?.tunnel.alive) {
        if (existing) return { error: 'target_delivery_unknown' }
        fail('desktop_not_connected')
      }
      if (workspace && active.managedWorktrees !== 1) fail('desktop_remote_workspace_selection_unavailable')
      if (!existing && state.intents.some((receipt) => receipt.connectionId === item.id && receipt.status === 'unknown')) fail('unknown_receipts_pending')
      if (!existing && state.intents.length >= MAX_RECEIPTS) fail('intent_receipt_capacity_exceeded')
      const intent: DesktopRemoteIntent = existing ?? {
        intentId: forwardedIntentId(input), connectionId: item.id, context: requestContext, createdAt: Date.now(), status: 'unknown',
        origin: { phonePeerFingerprint: input.phonePeerFingerprint, phoneIntentId: input.phoneIntentId, targetBinding: input.target.binding, payloadHash: input.payloadHash }
      }
      if (!existing) { state.intents.push(intent); await this.save(state) }
      let response: unknown
      try {
        response = await this.requestForConnection(item.id, { ...input.request, intentId: intent.intentId }, authorize)
      } catch (error) {
        if (!existing && isPreDispatchRejection(error)) {
          state.intents = state.intents.filter((receipt) => receipt.intentId !== intent.intentId)
          await this.save(state)
          if (error instanceof Error && error.message === 'desktop_remote_command_payload_conflict') fail('intent_payload_conflict')
          throw error
        }
        // A repeated delivery may have executed on the earlier attempt. Do not
        // turn another lost reply (or new rejection) into proof of nonexecution.
        intent.failure = submitFailure(error)
        await this.save(state)
        return { error: 'target_delivery_unknown' }
      }
      if (!record(response) || !uuid(response.runId) || (response.status !== 'recorded' && response.status !== 'duplicate')) {
        intent.failure = 'invalid_submit_response'
        await this.save(state)
        return { error: 'target_delivery_unknown' }
      }
      intent.runId = response.runId
      intent.status = 'recorded'
      await this.save(state)
      return response
    })
  }

  async mobileIntentStatus(input: { target: { id: string; binding: string }; phonePeerFingerprint: string; phoneIntentId: string; knownLogId?: string; authorizePeer?: () => void }): Promise<unknown> {
    const state = await this.state()
    const item = this.connection(state, input.target.id)
    if (item.pending || targetBinding(item) !== input.target.binding) fail('execution_target_binding_changed')
    if (!HASH.test(input.phonePeerFingerprint) || !uuid(input.phoneIntentId)) fail('invalid_intent_id')
    const intent = state.intents.find((receipt) => receipt.connectionId === item.id && receipt.origin?.phonePeerFingerprint === input.phonePeerFingerprint && receipt.origin.phoneIntentId === input.phoneIntentId && receipt.origin.targetBinding === input.target.binding)
    const downstreamId = intent?.intentId ?? forwardedIntentId(input)
    const authorize = () => this.authorizeMobileTarget(state, input.target, input.authorizePeer)
    authorize()
    let response: Record<string, unknown>
    try { response = await this.requestForConnection(item.id, { op: 'intentStatusAtLog', intentId: downstreamId,
      ...(input.knownLogId === undefined ? {} : { knownLogId: input.knownLogId }) }, authorize) }
    catch (error) {
      if (error instanceof Error && error.message === 'desktop_remote_orchestration_log_changed') throw error
      if (isExplicitUnknownIntent(error)) {
        if (!intent) fail('unknown_intent')
        if (intent.status === 'unknown') fail('unknown_receipts_pending')
      }
      fail('target_delivery_unknown')
    }
    if (intent && record(response) && record(response.intent) && uuid(response.intent.runId)) {
      intent.runId = response.intent.runId; intent.status = 'recorded'; await this.save(state)
    }
    return response
  }

  async submit(connectionIdValue: string, input: DesktopRemoteSubmit): Promise<DesktopRemoteIntent> {
    if (this.submitting.has(connectionIdValue)) fail('submission_in_progress')
    this.submitting.add(connectionIdValue)
    try { return await this.submitInternal(connectionIdValue, input) }
    finally { this.submitting.delete(connectionIdValue) }
  }

  protected async submitInternal(connectionIdValue: string, input: DesktopRemoteSubmit): Promise<DesktopRemoteIntent> {
    const state = await this.state(); const item = this.connection(state, connectionIdValue); assertSubmit(input)
    const active = this.active.get(connectionIdValue)
    const target = input.context.projectChat
    if (target) this.assertProjectOwner(connectionIdValue, { cwd: input.context.cwd, ...target })
    const knownLogId = target && this.statusSubscriptions.get(connectionIdValue)?.logId
    if (input.workspace && active?.tunnel.alive && active.managedWorktrees !== 1) fail('desktop_remote_workspace_selection_unavailable')
    const attachments = (input.attachments ?? []).map(normalizeDesktopAttachment)
    if (attachments.length > DESKTOP_ATTACHMENT_MAX_COUNT || attachments.reduce((total, attachment) => total + (attachment.size ?? 0), 0) > DESKTOP_ATTACHMENT_MAX_TOTAL_BYTES) fail('attachments_too_large')
    if (state.intents.some((receipt) => receipt.connectionId === connectionIdValue && receipt.status === 'unknown')) fail('unknown_receipts_pending')
    if (!this.active.get(connectionIdValue)?.tunnel.alive) fail('desktop_not_connected')
    const intent: DesktopRemoteIntent = { intentId: randomUUID(), connectionId: item.id, context: structuredClone(input.context), createdAt: Date.now(), status: 'unknown' }
    // A recorded run remains a durable receipt until its terminal state is
    // observed. Never evict active or merely unverified receipts to make room.
    if (state.intents.length >= MAX_RECEIPTS) fail('intent_receipt_capacity_exceeded')
    let attachmentEntries: unknown[] = []
    if (attachments.length > 0) {
        const capability = this.active.get(connectionIdValue)?.attachments
        if (capability) {
          attachmentEntries = await this.uploadAttachments(connectionIdValue, intent.intentId, attachments)
        } else {
          if (attachments.some((attachment) => (attachment.size ?? 0) > 512 * 1024) || attachments.reduce((total, attachment) => total + (attachment.size ?? 0), 0) > 700 * 1024) fail('desktop_remote_attachments_unsupported')
          attachmentEntries = attachments
        }
    }
    // Uploads cannot execute work. A crash during upload must not leave an
    // unknown submit receipt that permanently blocks a safely unsent draft.
    if (state.intents.some((receipt) => receipt.connectionId === connectionIdValue && receipt.status === 'unknown')) fail('unknown_receipts_pending')
    if (state.intents.length >= MAX_RECEIPTS) fail('intent_receipt_capacity_exceeded')
    const detail = canonicalJson({ cwd: input.context.cwd, providerId: input.context.providerId, ...(input.context.agentProfileId ? { agentProfileId: input.context.agentProfileId } : {}), prompt: input.prompt,
      ...(target ? { projectChat: target } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}), ...(input.modelProviderId ? { modelProviderId: input.modelProviderId } : {}), ...(input.effort ? { effort: input.effort } : {}), ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}), ...(input.context.externalSessionId ? { resume: input.context.externalSessionId } : {}), ...(input.workspace ? { workspace: input.workspace } : {}), ...(attachmentEntries.length > 0 ? { attachments: attachmentEntries } : {}) })
    state.intents.push(intent)
    await this.save(state) // Durable fence immediately before the actual submit.
    let response: unknown
    try {
      response = await this.write(connectionIdValue, {
        op: target ? 'projectSubmit' : 'submit', intentId: intent.intentId, detail,
        ...(knownLogId ? { knownLogId } : {}), ...(input.mode === 'queue' ? { mode: 'queue' } : {})
      }, target ? () => {
        if (this.active.get(connectionIdValue) !== active) fail('execution_target_binding_changed')
        this.assertProjectOwner(connectionIdValue, { cwd: input.context.cwd, ...target })
      } : undefined)
    }
    catch (error) {
      if (!isPreDispatchRejection(error)) {
        intent.failure = submitFailure(error)
        await this.save(state)
        return structuredClone(intent)
      }
      state.intents = state.intents.filter((receipt) => receipt.intentId !== intent.intentId)
      await this.save(state)
      throw error
    }
    if (!record(response) || !uuid(response.runId) || (response.status !== 'recorded' && response.status !== 'duplicate')) {
      // A malformed or untrusted acknowledgement is not proof that the host
      // rejected the write. Keep the stable intent id for reconciliation.
      intent.failure = 'invalid_submit_response'
      await this.save(state)
      return structuredClone(intent)
    }
    intent.runId = response.runId; intent.status = 'recorded'; await this.save(state); return structuredClone(intent)
  }

  async intentStatus(connectionIdValue: string, intentId: string): Promise<DesktopRemoteIntent> {
    const state = await this.state(); this.connection(state, connectionIdValue)
    if (!uuid(intentId)) fail('invalid_intent_id')
    const local = state.intents.find((item) => item.connectionId === connectionIdValue && item.intentId === intentId)
    if (!local) fail('unknown_intent')
    let response: Record<string, unknown>
    try { response = await this.requestForConnection(connectionIdValue, { op: 'intentStatusAtLog', intentId }) }
    catch (error) { if (isExplicitUnknownIntent(error)) return structuredClone(local); throw error }
    return this.confirmIntent(state, local, response)
  }

  async resolveIntent(connectionIdValue: string, intentId: string): Promise<DesktopRemoteIntent> {
    return this.serializeWrite(connectionIdValue, async () => {
      const state = await this.state(); this.connection(state, connectionIdValue)
      if (!uuid(intentId)) fail('invalid_intent_id')
      const local = state.intents.find((item) => item.connectionId === connectionIdValue && item.intentId === intentId)
      if (!local) fail('unknown_intent')
      if (local.status === 'recorded') return structuredClone(local)
      // Only an authenticated host receipt can lift the connection-wide fence.
      // Old hosts, lost replies and invalid responses leave this receipt unknown.
      const response = await this.requestForConnection(connectionIdValue, { op: 'resolveIntent', intentId })
      return this.confirmIntent(state, local, response)
    })
  }

  protected async confirmIntent(state: EncryptedState, local: DesktopRemoteIntent, response: Record<string, unknown>): Promise<DesktopRemoteIntent> {
    if (!record(response.intent) || !uuid(response.intent.runId) || !['recorded', 'dispatched', 'settled', 'failed', 'cancelled'].includes(String(response.intent.state))) fail('invalid_intent_status_response')
    local.runId = response.intent.runId; local.status = 'recorded'; await this.save(state); return structuredClone(local)
  }

}
