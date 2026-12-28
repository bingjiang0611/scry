import type { ConversationPage, ConversationSendRequest, ConversationSendResult } from '@shared/conversation-api'
import { isAgentPermissionMode, type AgentInputAttachment } from '@shared/runtime'
import { NOT_SENT_REASON_LIMIT, updateComposerDraft, type ComposerDraft, type ComposerDraftAttachment,
  type ComposerDraftStore, type ComposerPendingSubmission, type ComposerUnknownReceipt } from './composer-drafts'
import { readReceiptTurns } from './receipt-lookup'

export type PendingResolution =
  | { kind: 'accepted' }
  | { kind: 'not_sent' }
  | { kind: 'pending' }
  | { kind: 'unknown'; reason?: string }
  | { kind: 'absent' }

export function resolvePendingSubmission(
  pending: Pick<ComposerPendingSubmission, 'commandId'>,
  turns: ConversationPage['turns']
): PendingResolution {
  const turn = turns.find(candidate => candidate.commandId === pending.commandId)
  if (!turn) return { kind: 'absent' }
  const delivery = turn.fallback?.delivery ?? turn.delivery
  if (delivery.status === 'accepted') return { kind: 'accepted' }
  if (delivery.status === 'not_sent') return { kind: 'not_sent' }
  if (delivery.status === 'pending') return { kind: 'pending' }
  if (delivery.status === 'unknown') return { kind: 'unknown', reason: delivery.reason }
  return { kind: 'absent' }
}

export function dispatchedDraft(
  draft: ComposerDraft,
  pending: ComposerPendingSubmission,
  submittedIds: ReadonlySet<string>,
  preserveDraft = false
): ComposerDraft {
  const input = preserveDraft || draft.input !== pending.prompt ? draft.input : ''
  return {
    ...(draft.workspace ? { workspace: draft.workspace } : {}),
    input,
    attachments: preserveDraft
      ? draft.attachments
      : draft.attachments.filter(attachment => !submittedIds.has(attachment.id)),
    ...(draft.receipts?.length ? { receipts: draft.receipts } : {}),
    pending
  }
}

export function clearPendingSubmission(draft: ComposerDraft, commandId: string): ComposerDraft {
  if (draft.pending?.commandId !== commandId) return draft
  const { pending: _pending, ...rest } = draft
  return rest
}

export function updatePendingPhase(
  draft: ComposerDraft,
  commandId: string,
  phase: ComposerPendingSubmission['phase']
): ComposerDraft {
  if (draft.pending?.commandId !== commandId) return draft
  return { ...draft, pending: { ...draft.pending, phase } }
}

export function settleOwnedPending(
  current: ComposerPendingSubmission | undefined,
  commandId: string
): ComposerPendingSubmission | undefined {
  return current && current.commandId === commandId ? current : undefined
}

export interface PendingContent {
  prompt: string
  attachments: ComposerDraftAttachment[]
}

export function pendingContent(pending: ComposerPendingSubmission): PendingContent {
  return { prompt: pending.prompt, attachments: pending.attachments }
}

export function unknownReceiptFromPending(
  pending: ComposerPendingSubmission,
  reason: string | undefined
): ComposerUnknownReceipt {
  return {
    commandId: pending.commandId,
    conversationId: pending.conversationId,
    prompt: pending.prompt,
    attachments: pending.attachments,
    reason: (reason ?? '').slice(0, NOT_SENT_REASON_LIMIT),
    submittedAt: pending.submittedAt
  }
}

export function removeUnknownReceipt(draft: ComposerDraft, commandId: string): ComposerDraft {
  if (!draft.receipts?.some(receipt => receipt.commandId === commandId)) return draft
  const receipts = draft.receipts.filter(receipt => receipt.commandId !== commandId)
  const { receipts: _receipts, ...rest } = draft
  return receipts.length ? { ...rest, receipts } : rest
}

export function settlePendingSubmission({
  draftStore, draftKey, commandId, turns
}: {
  draftStore: Pick<ComposerDraftStore, 'getSnapshot' | 'update' | 'flushDrafts'>
  draftKey: string
  commandId: string
  turns: ConversationPage['turns']
}): PendingResolution | undefined {
  const before = draftStore.getSnapshot().get(draftKey)
  const ownedPending = settleOwnedPending(before?.pending, commandId)
  const ownedReceipt = before?.receipts?.find(receipt => receipt.commandId === commandId)
  if (!ownedPending && !ownedReceipt) return undefined
  const resolution = resolvePendingSubmission({ commandId }, turns)
  if (resolution.kind === 'accepted') {
    draftStore.update(drafts => updateComposerDraft(drafts, draftKey,
      draft => removeUnknownReceipt(clearPendingSubmission(draft, commandId), commandId)).drafts)
    draftStore.flushDrafts()
    return resolution
  }
  if (resolution.kind !== 'unknown') return resolution
  const reason = (resolution.reason ?? '').slice(0, NOT_SENT_REASON_LIMIT)
  if (!ownedPending) {
    if (ownedReceipt?.reason === reason) return resolution
    draftStore.update(drafts => updateComposerDraft(drafts, draftKey, draft => {
      if (!draft.receipts?.some(receipt => receipt.commandId === commandId)) return draft
      return {
        ...draft,
        receipts: draft.receipts.map(receipt =>
          receipt.commandId === commandId ? { ...receipt, reason } : receipt)
      }
    }).drafts)
    draftStore.flushDrafts()
    return resolution
  }
  const receipt = unknownReceiptFromPending(ownedPending, resolution.reason)
  draftStore.update(drafts => updateComposerDraft(drafts, draftKey, draft => {
    if (draft.pending?.commandId !== commandId &&
      !draft.receipts?.some(item => item.commandId === commandId)) return draft
    const { pending: _pending, ...rest } = clearPendingSubmission(draft, commandId)
    const receipts = [...(rest.receipts ?? []).filter(item => item.commandId !== commandId), receipt]
    return { ...rest, receipts }
  }).drafts)
  draftStore.flushDrafts()
  return resolution
}

export async function reconcilePendingDrafts({
  draftStore, read, conversationId
}: {
  draftStore: Pick<ComposerDraftStore, 'getSnapshot' | 'update' | 'flushDrafts'>
  read: (conversationId: string, beforeOrdinal?: number) => Promise<ConversationPage>
  conversationId?: string
}): Promise<void> {
  const targets = [...draftStore.getSnapshot()].flatMap(([draftKey, draft]) => {
    const byConversation = new Map<string, string[]>()
    const pending = draft.pending
    if (pending && !pending.notSent) {
      const ids = byConversation.get(pending.conversationId) ?? []
      ids.push(pending.commandId)
      byConversation.set(pending.conversationId, ids)
    }
    for (const receipt of draft.receipts ?? []) {
      const ids = byConversation.get(receipt.conversationId) ?? []
      if (!ids.includes(receipt.commandId)) ids.push(receipt.commandId)
      byConversation.set(receipt.conversationId, ids)
    }
    return [...byConversation].flatMap(([target, commandIds]) => {
      if (conversationId !== undefined && target !== conversationId) return []
      return [{ draftKey, conversationId: target, commandIds }]
    })
  })
  await Promise.all(targets.map(async ({ draftKey, commandIds, conversationId: target }) => {
    for (const commandId of commandIds) {
      let turns: ConversationPage['turns']
      try {
        turns = await readReceiptTurns(read, target, commandId)
      } catch {
        continue
      }
      settlePendingSubmission({ draftStore, draftKey, commandId, turns })
    }
  }))
}

export type SubmissionResult =
  | { status: 'sent'; commandId: string; duplicate: boolean }
  | { status: 'not-sent'; commandId: string; error: string }
  | { status: 'unknown'; commandId: string; error: string }
  | { status: 'refused'; error: string }
  | { status: 'not-prepared'; error: string }
  | { status: 'aborted' }

export interface SubmissionInput {
  prompt: string
  attachments: ComposerDraftAttachment[]
  replaceCommandId?: string
  preserveDraft?: boolean
}

export async function runSubmission({
  draftStore, draftKey, prepare, send, input, isActive = () => true, now = Date.now()
}: {
  draftStore: Pick<ComposerDraftStore, 'getSnapshot' | 'update' | 'flushDrafts'>
  draftKey: string
  prepare: (prompt: string, attachments: AgentInputAttachment[], commandId: string) => Promise<ConversationSendRequest>
  send: (request: ConversationSendRequest) => Promise<ConversationSendResult>
  input: SubmissionInput
  isActive?: () => boolean
  now?: number
}): Promise<SubmissionResult> {
  if (!isActive()) return { status: 'aborted' }
  let request: ConversationSendRequest
  try {
    request = await prepare(input.prompt, input.attachments.map(({ previewUrl: _preview, id: _id, ...rest }) => ({ ...rest })),
      globalThis.crypto.randomUUID())
  } catch (error) {
    return { status: 'not-prepared', error: error instanceof Error ? error.message : String(error) }
  }
  if (!isActive()) return { status: 'aborted' }
  const submission: ComposerPendingSubmission = {
    commandId: request.commandId,
    conversationId: request.conversationId,
    prompt: input.prompt,
    attachments: input.attachments,
    target: {
      providerId: request.providerId,
      ...(request.agentProfileId ? { agentProfileId: request.agentProfileId } : {}),
      ...(request.model ? { model: { ...request.model } } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
      permissionMode: request.permissionMode ?? 'default'
    },
    selectedItems: request.selectedItems.map(item => ({ ...item })),
    expectedRevision: request.expectedRevision,
    expectedContinuationKey: request.expectedContinuationKey,
    phase: 'unknown',
    submittedAt: now
  }
  const previousDraft = draftStore.getSnapshot().get(draftKey)
  const submittedIds = new Set(input.attachments.map(attachment => attachment.id))
  let refused: boolean = false
  draftStore.update(drafts => {
    const result = updateComposerDraft(drafts, draftKey, draft => dispatchedDraft(
      input.replaceCommandId ? clearPendingSubmission(draft, input.replaceCommandId) : draft,
      submission, submittedIds, input.preserveDraft))
    if (result.refused) { refused = true; return drafts }
    return result.drafts
  })
  if (refused) return { status: 'refused', error: PENDING_CAPACITY_FULL }
  if (draftStore.flushDrafts() !== true) {
    draftStore.update(drafts => {
      if (drafts.get(draftKey)?.pending?.commandId !== submission.commandId) return drafts
      const restored = new Map(drafts)
      if (previousDraft) restored.set(draftKey, previousDraft)
      else restored.delete(draftKey)
      return restored
    })
    return { status: 'refused', error: DURABLE_WRITE_FAILED }
  }
  return dispatchSubmission(draftStore, draftKey, request, send)
}

export async function continuePendingSubmission({ draftStore, draftKey, send }: {
  draftStore: Pick<ComposerDraftStore, 'getSnapshot' | 'update' | 'flushDrafts'>
  draftKey: string
  send: (request: ConversationSendRequest) => Promise<ConversationSendResult>
}): Promise<SubmissionResult> {
  const pending = draftStore.getSnapshot().get(draftKey)?.pending
  if (!pending || pending.phase !== 'unknown' || pending.notSent) return { status: 'aborted' }
  const { providerId, permissionMode } = pending.target
  if ((providerId !== 'claude' && providerId !== 'codex' && providerId !== 'pi' && providerId !== 'rotom' &&
    providerId !== 'qoder' && providerId !== 'opencode' && providerId !== 'antigravity') || !isAgentPermissionMode(permissionMode)) {
    return { status: 'refused', error: '原发送目标无效；原文与图片已保留。' }
  }
  if (draftStore.flushDrafts() !== true) return { status: 'refused', error: DURABLE_WRITE_FAILED }
  const request: ConversationSendRequest = structuredClone({
    ...pending.target, providerId, permissionMode,
    conversationId: pending.conversationId, commandId: pending.commandId,
    prompt: pending.prompt, attachments: pending.attachments.map(({ id: _id, previewUrl: _url, ...image }) => image),
    expectedRevision: pending.expectedRevision, expectedContinuationKey: pending.expectedContinuationKey,
    selectedItems: pending.selectedItems
  })
  return dispatchSubmission(draftStore, draftKey, request, send, true)
}

async function dispatchSubmission(
  draftStore: Pick<ComposerDraftStore, 'getSnapshot' | 'update' | 'flushDrafts'>,
  draftKey: string,
  request: ConversationSendRequest,
  send: (request: ConversationSendRequest) => Promise<ConversationSendResult>,
  continuing = false
): Promise<SubmissionResult> {
  try {
    const result = await send(request)
    if (result.status === 'not_sent') {
      // A refusal of this retry does not fence an earlier request whose reply was lost.
      if (continuing) return { status: 'unknown', commandId: request.commandId, error: result.reason }
      draftStore.update(drafts => updateComposerDraft(drafts, draftKey,
        draft => markPendingNotSent(draft, request.commandId, result.reason)).drafts)
      draftStore.flushDrafts()
      return { status: 'not-sent', commandId: request.commandId, error: result.reason }
    }
    draftStore.update(drafts => updateComposerDraft(drafts, draftKey,
      draft => updatePendingPhase(draft, request.commandId, 'dispatched')).drafts)
    draftStore.flushDrafts()
    return { status: 'sent', commandId: request.commandId, duplicate: result.disposition === 'duplicate' }
  } catch (error) {
    draftStore.update(drafts => updateComposerDraft(drafts, draftKey,
      draft => updatePendingPhase(draft, request.commandId, 'unknown')).drafts)
    draftStore.flushDrafts()
    return { status: 'unknown', commandId: request.commandId,
      error: error instanceof Error ? error.message : String(error) }
  }
}

export function markPendingNotSent(draft: ComposerDraft, commandId: string, reason: string): ComposerDraft {
  if (draft.pending?.commandId !== commandId) return draft
  return { ...draft, pending: { ...draft.pending, notSent: { reason: reason.slice(0, NOT_SENT_REASON_LIMIT) } } }
}

export const DURABLE_WRITE_FAILED = '本地存储不可用，发送状态与原文无法保存；本次没有发送。'
export const PENDING_CAPACITY_FULL =
  '待核对的发送已有 8 条；为避免覆盖最旧一条的原文，本次没有发送。请先核对其中一条的状态。'

export type PendingRecoveryState = 'not_sent' | 'unresolved'

export function pendingRecovery(
  pending: Pick<ComposerPendingSubmission, 'phase' | 'notSent'>,
  health: PendingResolution | undefined
): { state: PendingRecoveryState; reason?: string } | undefined {
  if (health?.kind === 'not_sent') return { state: 'not_sent' }
  if (health?.kind === 'unknown') return { state: 'unresolved', ...(health.reason ? { reason: health.reason } : {}) }
  if (pending.notSent !== undefined) return { state: 'not_sent', reason: pending.notSent.reason }
  if (health?.kind === 'absent') return { state: 'unresolved' }
  if (health?.kind === 'pending' && pending.phase === 'unknown') return { state: 'unresolved' }
  if (health === undefined && pending.phase === 'unknown') return { state: 'unresolved' }
  return undefined
}
