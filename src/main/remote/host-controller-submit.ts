import type { DesktopAttachmentReference, DesktopAttachmentStore } from './desktop-attachments'
import { stampAttachmentPeer, parseRouting } from './host-controller-routing'
import type { RemoteIntentRouting } from './host-controller-types'
import { permissionEffect, permissionEffectWithinCaller } from '../../shared/permission-policy'
import { isAgentPermissionMode } from '../../shared/runtime-types'
import type { OrchestrationAuthorityHooks, OrchestrationImmediateDispatchChecks } from './orchestration-seam'
import type { RemoteGateway, scopedIntentId as ScopedIntentId } from './remote-gateway'
import type { RemoteDispatcher } from './remote-dispatcher'
import type { RunLifecycle, SessionLedger } from './session-ledger'
import { claimModeOf } from '../../host-runtime/orchestration/dispatch-mode'

// Intent submission. A device submission is a durable intent: recording it is not
// executing it, and a resent intent with the same id stays idempotent even after
// its blobs were cleaned up.
export interface SubmitDeps {
  authorizeDevice(peer: string): void
  ledger: SessionLedger
  gateway: RemoteGateway
  dispatcher: RemoteDispatcher
  attachmentStore?: DesktopAttachmentStore
  scopedIntentId: typeof ScopedIntentId
  orchestration?: OrchestrationAuthorityHooks
  immediateDispatch?: OrchestrationImmediateDispatchChecks
}

export interface SubmitResult { runId: string; status: 'recorded' | 'duplicate'; seq: number }

export async function assertProjectAccess(
  deps: Pick<SubmitDeps, 'authorizeDevice' | 'gateway' | 'orchestration' | 'immediateDispatch'>,
  peer: string,
  routing: RemoteIntentRouting
): Promise<void> {
  const { projectChat, cwd, providerId, permissionMode = 'default' } = routing
  if (!projectChat || !deps.orchestration?.assertProjectChatTarget) throw new Error('project_chat_unavailable')
  const check = (): void => {
    deps.authorizeDevice(peer)
    if (deps.gateway.grantScope(peer) !== 'remote') throw new Error('device_not_authorized')
    if (deps.immediateDispatch?.authorizeWorkspace(cwd, 'remote') !== cwd) throw new Error('workspace_not_authorized')
    const ceiling = process.env.SCRY_REMOTE_PERMISSION_MODE
    if (!permissionEffect(providerId, permissionMode) ||
        (ceiling && (!isAgentPermissionMode(ceiling) || !permissionEffectWithinCaller(providerId, ceiling, providerId, permissionMode)))) {
      throw new Error('project_permission_unavailable')
    }
  }
  try {
    check()
    await deps.orchestration.assertProjectChatTarget(cwd, projectChat)
    check()
  } catch (error) {
    if (error instanceof Error && ['device_not_authorized', 'project_chat_unavailable'].includes(error.message)) throw error
    throw new Error('invalid_project_chat_target')
  }
}

// Called before the peer is authorized: an attachment-bearing intent only arrives
// through the validated submit path, where the peer is known.
export function submitIntent(
  deps: SubmitDeps,
  peerCertSHA256: string,
  input: { intentId: string; detail?: string; mode?: 'immediate' | 'queue' }
): SubmitResult {
  const stamped = stampAttachmentPeer(peerCertSHA256, input.detail)
  if (stamped.project) throw new Error('invalid_target')
  if (stamped.referenced) throw new Error('attachment_requires_validated_submit')
  // D1/D2: a managed conversation is a session like any other, so the App's stated mode reaches the
  // authority here too. Dropping it made a queue claim arrive as an immediate dispatch and be
  // refused as `session_run_active`.
  const claimMode = claimModeOf(input.mode)
  if (claimMode === 'invalid') throw new Error('invalid_claim_mode')
  if (deps.orchestration) {
    deps.authorizeDevice(peerCertSHA256)
    const scoped = deps.scopedIntentId(peerCertSHA256, input.intentId)
    const auth = deps.orchestration.submitSync({
      peerCertSHA256,
      grantScope: deps.gateway.grantScope(peerCertSHA256),
      scopedIntentId: scoped,
      detail: input.detail,
      ...(claimMode ? { claimMode } : {}),
      ...(deps.immediateDispatch ? { immediateDispatch: deps.immediateDispatch } : {})
    })
    if (auth.status === 'duplicate') return auth
    try {
      deps.gateway.submitIntent(peerCertSHA256, { ...input, runId: auth.runId })
    } catch (error) {
      try { deps.orchestration.compensateSubmitFailure(auth.runId, 'submit_side_effect_failed') } catch { /* preserve original error */ }
      throw error
    }
    deps.dispatcher.pump()
    return auth
  }
  return recordIntent(deps, peerCertSHA256, input)
}

export async function submitReceivedIntent(
  deps: SubmitDeps,
  peer: string,
  input: { intentId: string; detail?: string; knownLogId?: string; claimMode?: 'immediate' | 'queued'; projectSubmit?: true }
): Promise<SubmitResult> {
  deps.authorizeDevice(peer)
  assertExpectedLog(deps.orchestration, input.knownLogId)
  const { detail, referenced, project } = stampAttachmentPeer(peer, input.detail)
  if (project !== input.projectSubmit) throw new Error(input.projectSubmit ? 'invalid_project_chat_target' : 'invalid_target')
  let target: RemoteIntentRouting | undefined
  if (project) {
    try { target = parseRouting(detail) } catch { throw new Error('invalid_project_chat_target') }
    if (target.attachmentPeer && (!referenced || target.attachmentPeer !== peer)) throw new Error('invalid_project_chat_target')
  }
  const scoped = deps.scopedIntentId(peer, input.intentId)
  if (referenced && !(deps.orchestration
    ? deps.orchestration.hasSubmitReceipt(peer, scoped)
    : deps.ledger.intentRun(scoped))) {
    const routing = target ?? parseRouting(detail)
    if (!deps.attachmentStore) throw new Error('desktop_remote_attachments_unsupported')
    const references = (routing.attachments ?? []).map((item) => ({ ...item, peer })) as DesktopAttachmentReference[]
    await deps.attachmentStore.validateReferences(peer, input.intentId, references)
  }
  if (target) await assertProjectAccess(deps, peer, target)
  // Existing receipts are compared by the ledger, even after terminal cleanup
  // removed their blobs. A lost acknowledgement must remain idempotent.
  deps.authorizeDevice(peer)
  assertExpectedLog(deps.orchestration, input.knownLogId)
  if (deps.orchestration) {
    const auth = await deps.orchestration.submitAsync({
      peerCertSHA256: peer,
      grantScope: deps.gateway.grantScope(peer),
      scopedIntentId: scoped,
      detail,
      ...(input.claimMode ? { claimMode: input.claimMode } : {}),
      // Project targets also require the normal peer and trust recheck at outbox claim.
      ...(!target && deps.immediateDispatch ? { immediateDispatch: deps.immediateDispatch } : {})
    }, (runId) => {
      try {
        deps.gateway.submitIntent(peer, { ...input, detail, runId })
      } catch (error) {
        try { deps.orchestration!.compensateSubmitFailure(runId, 'submit_side_effect_failed') } catch { /* preserve original error */ }
        throw error
      }
    })
    if (auth.status === 'recorded') deps.dispatcher.pump()
    return auth
  }
  return recordIntent(deps, peer, { ...input, detail })
}

export function assertExpectedLog(orchestration: OrchestrationAuthorityHooks | undefined, knownLogId?: string): void {
  if (knownLogId !== undefined && orchestration?.currentLogId?.() !== knownLogId) {
    throw new Error('orchestration_log_changed')
  }
}

function recordIntent(deps: SubmitDeps, peer: string, input: { intentId: string; detail?: string }): SubmitResult {
  const result = deps.gateway.submitIntent(peer, input)
  deps.dispatcher.pump()
  return result
}

export function resolveIntentCommand(
  deps: SubmitDeps,
  peerCertSHA256: string,
  input: { intentId: string }
): { runId: string; state: RunLifecycle } {
  if (deps.orchestration) {
    deps.authorizeDevice(peerCertSHA256)
    return deps.orchestration.resolveIntent({
      peerCertSHA256,
      grantScope: deps.gateway.grantScope(peerCertSHA256),
      scopedIntentId: deps.scopedIntentId(peerCertSHA256, input.intentId)
    })
  }
  return deps.gateway.resolveIntent(peerCertSHA256, input)
}
