import type { AgentInputAttachment } from '@shared/runtime'
import type {
  ConversationApi,
  ConversationSendRequest,
  ConversationSummary,
  ConversationTargetRequest
} from '@shared/conversation-api'
import type { PreparedWorkspace, WorkspaceStartSelection } from '@shared/workspace-selection'
import { isWorkspaceStartCancelledError } from '@shared/workspace-selection'
import {
  composerDraftKey,
  hasUnresolvedSubmissionCapacity,
  updateComposerDraft,
  type ComposerDraft,
  type ComposerDraftAttachment,
  type ComposerDraftStore,
  type ComposerPendingSubmission
} from './composer-drafts'
import {
  clearPendingSubmission, dispatchedDraft, markPendingNotSent, updatePendingPhase,
  DURABLE_WRITE_FAILED, PENDING_CAPACITY_FULL
} from './composer-pending'
import { prepareConversationSend } from './conversation-handoff'
import { workspaceCopy } from './constants/workspace-copy'

export function conversationDraftKey(conversation: Pick<ConversationSummary, 'id' | 'cwd'>): string {
  return composerDraftKey({ providerId: 'conversation', cwd: conversation.cwd, sessionId: conversation.id })
}

/** Provider-scoped key that matches `useIntegrations`'s per-session model/effort map. */
export function conversationModelKey(
  conversation: Pick<ConversationSummary, 'id' | 'cwd'>,
  target: Pick<ConversationTargetRequest, 'providerId' | 'agentProfileId'>
): string {
  return composerDraftKey({
    providerId: target.providerId,
    ...(target.agentProfileId ? { agentProfileId: target.agentProfileId } : {}),
    cwd: conversation.cwd,
    sessionId: conversation.id
  })
}

/** Prepares the chosen worktree cwd without starting a Provider run; retries reuse the journal. */
export async function prepareWorkspaceWithReceipt(
  cwd: string,
  selection: WorkspaceStartSelection,
  api: Pick<Window['scry']['workspaceSelection'], 'prepare' | 'inspectStart'> = window.scry.workspaceSelection
): Promise<PreparedWorkspace> {
  try {
    return await api.prepare({ cwd, workspace: selection })
  } catch (error) {
    if (isWorkspaceStartCancelledError(error)) throw error
    const status = await api.inspectStart({
      repositoryId: selection.intent.repositoryId,
      operationId: selection.operationId
    })
    const receipt = status.status === 'available' ? status.data : null
    if (receipt?.cancelled) throw new Error(receipt.operation.message, { cause: error })
    if (receipt?.phase === 'prepared' && receipt.operation.status === 'succeeded' &&
        receipt.operation.action === 'prepareWorkspace' && receipt.operation.id === selection.operationId &&
        receipt.operation.repositoryId === selection.intent.repositoryId &&
        receipt.workspace?.operationId === selection.operationId)
      return receipt.workspace
    if (status.status === 'available' && status.data && ['git_requested', 'start_requested'].includes(status.data.phase))
      throw new Error(workspaceCopy.unknown, { cause: error })
    throw error
  }
}

export type ManagedFirstSendOutcome =
  | { status: 'sent'; conversation: ConversationSummary; preparedWorkspace?: PreparedWorkspace }
  | { status: 'not-sent'; reason: string; preparedWorkspace?: PreparedWorkspace }
  | { status: 'unknown'; conversation: ConversationSummary; reason: string; preparedWorkspace?: PreparedWorkspace }
  | { status: 'not-prepared'; reason: string; cancelled?: boolean }

export interface ManagedFirstSendArgs {
  api: Pick<ConversationApi, 'create' | 'preview' | 'send' | 'discardEmpty'>
  draftStore: Pick<ComposerDraftStore, 'getSnapshot' | 'update' | 'flushDrafts'>
  sourceDraftKey: string
  cwd: string
  workspace?: WorkspaceStartSelection
  prepareWorkspace?: (selection: WorkspaceStartSelection, cwd: string) => Promise<PreparedWorkspace>
  target: ConversationTargetRequest
  prompt: string
  attachments: AgentInputAttachment[]
  draftAttachments: ComposerDraftAttachment[]
  commandId?: string
  now?: () => number
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function discardEmptyQuietly(api: Pick<ConversationApi, 'discardEmpty'>, id: string): Promise<boolean> {
  try {
    return await api.discardEmpty(id)
  } catch {
    return false
  }
}

function targetSnapshot(target: ConversationTargetRequest): ComposerPendingSubmission['target'] {
  return {
    providerId: target.providerId,
    ...(target.agentProfileId ? { agentProfileId: target.agentProfileId } : {}),
    ...(target.model ? { model: { ...target.model } } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
    permissionMode: target.permissionMode ?? 'default'
  }
}

function sameDraftContent(a: ComposerDraft, b: ComposerDraft | undefined): boolean {
  return b !== undefined && a.input === b.input &&
    a.attachments.length === b.attachments.length &&
    a.attachments.every((item, index) => item.id === b.attachments[index]?.id) &&
    JSON.stringify(a.workspace ?? null) === JSON.stringify(b.workspace ?? null)
}

function sourceAfterTransfer(
  current: ComposerDraft | undefined,
  baseline: ComposerDraft | undefined,
  prompt: string,
  submittedIds: ReadonlySet<string>
): ComposerDraft | undefined {
  if (!current || sameDraftContent(current, baseline)) return undefined
  const input = current.input === prompt || current.input === baseline?.input ? '' : current.input
  const attachments = current.attachments.filter(item => !submittedIds.has(item.id))
  if (!input && attachments.length === 0 && !current.workspace) return undefined
  return {
    ...(current.workspace ? { workspace: current.workspace } : {}),
    input,
    attachments
  }
}

function restoreOwnedReceipt(
  drafts: ReadonlyMap<string, ComposerDraft>,
  conversationKey: string,
  commandId: string,
  sourceKey: string,
  sourceDraft: ComposerDraft | undefined,
  insertedSource: ComposerDraft | undefined
): ReadonlyMap<string, ComposerDraft> {
  const current = drafts.get(conversationKey)
  if (current?.pending?.commandId !== commandId) return drafts
  const next = new Map(drafts)
  const cleared = clearPendingSubmission(current, commandId)
  if (cleared.input || cleared.attachments.length > 0 || cleared.workspace || cleared.pending) next.set(conversationKey, cleared)
  else next.delete(conversationKey)
  if (next.get(sourceKey) === insertedSource) {
    if (sourceDraft) next.set(sourceKey, sourceDraft)
    else next.delete(sourceKey)
  }
  return next
}

/**
 * Runs the first send of a blank local new session as a managed conversation.
 *
 * The fresh conversation is created in the prepared cwd, its pending receipt is made
 * durable before the send IPC, and a proven `not_sent` rolls the empty conversation back
 * while restoring the exact draft. An unknown outcome keeps the receipt and conversation
 * so the user can inspect it without an automatic resend.
 */
export async function runManagedFirstSend(args: ManagedFirstSendArgs): Promise<ManagedFirstSendOutcome> {
  if (!hasUnresolvedSubmissionCapacity(args.draftStore.getSnapshot())) {
    return { status: 'not-prepared', reason: PENDING_CAPACITY_FULL }
  }
  const sourceAtStart = args.draftStore.getSnapshot().get(args.sourceDraftKey)
  let preparedWorkspace: PreparedWorkspace | undefined
  if (args.workspace) {
    if (!args.prepareWorkspace) return { status: 'not-prepared', reason: workspaceCopy.unknown }
    try {
      preparedWorkspace = await args.prepareWorkspace(args.workspace, args.cwd)
    } catch (error) {
      return {
        status: 'not-prepared',
        reason: messageOf(error),
        ...(isWorkspaceStartCancelledError(error) ? { cancelled: true } : {})
      }
    }
  }
  const targetCwd = preparedWorkspace?.cwd ?? args.cwd
  let conversation: ConversationSummary
  try {
    conversation = await args.api.create(targetCwd)
  } catch (error) {
    return { status: 'not-prepared', reason: messageOf(error) }
  }
  const commandId = args.commandId ?? globalThis.crypto.randomUUID()
  let request: ConversationSendRequest
  try {
    request = await prepareConversationSend(args.api, conversation.id, args.target, args.prompt, commandId, args.attachments)
  } catch (error) {
    await discardEmptyQuietly(args.api, conversation.id)
    return { status: 'not-prepared', reason: messageOf(error) }
  }
  const conversationKey = conversationDraftKey(conversation)
  const previousDrafts = args.draftStore.getSnapshot()
  const sourceDraft = previousDrafts.get(args.sourceDraftKey)
  const pending: ComposerPendingSubmission = {
    commandId,
    conversationId: conversation.id,
    prompt: args.prompt,
    attachments: args.draftAttachments,
    target: targetSnapshot(args.target),
    selectedItems: request.selectedItems.map(item => ({ ...item })),
    expectedRevision: request.expectedRevision,
    expectedContinuationKey: request.expectedContinuationKey,
    phase: 'unknown',
    submittedAt: args.now?.() ?? Date.now()
  }
  const submittedIds = new Set(args.draftAttachments.map(item => item.id))
  let refused = false
  let insertedSource: ComposerDraft | undefined
  args.draftStore.update(drafts => {
    const base = new Map(drafts)
    insertedSource = sourceAfterTransfer(sourceDraft, sourceAtStart, args.prompt, submittedIds)
    if (insertedSource) base.set(args.sourceDraftKey, insertedSource)
    else base.delete(args.sourceDraftKey)
    const result = updateComposerDraft(base, conversationKey, draft => dispatchedDraft(draft, pending, submittedIds))
    if (result.refused) {
      refused = true
      return drafts
    }
    return result.drafts
  })
  if (refused) {
    await discardEmptyQuietly(args.api, conversation.id)
    return { status: 'not-prepared', reason: PENDING_CAPACITY_FULL }
  }
  const insertedDrafts = args.draftStore.getSnapshot()
  if (args.draftStore.flushDrafts() !== true) {
    args.draftStore.update(drafts => drafts === insertedDrafts
      ? previousDrafts
      : restoreOwnedReceipt(drafts, conversationKey, commandId, args.sourceDraftKey, sourceDraft, insertedSource))
    await discardEmptyQuietly(args.api, conversation.id)
    return { status: 'not-prepared', reason: DURABLE_WRITE_FAILED }
  }
  try {
    const result = await args.api.send(request)
    if (result.status === 'not_sent') {
      const discarded = await discardEmptyQuietly(args.api, conversation.id)
      if (discarded) {
        args.draftStore.update(drafts => restoreOwnedReceipt(
          drafts, conversationKey, commandId, args.sourceDraftKey, sourceDraft, insertedSource))
        args.draftStore.flushDrafts()
        return { status: 'not-sent', reason: result.reason, ...(preparedWorkspace ? { preparedWorkspace } : {}) }
      }
      args.draftStore.update(drafts => updateComposerDraft(drafts, conversationKey,
        draft => markPendingNotSent(draft, commandId, result.reason)).drafts)
      args.draftStore.flushDrafts()
      return { status: 'unknown', conversation, reason: result.reason, ...(preparedWorkspace ? { preparedWorkspace } : {}) }
    }
    args.draftStore.update(drafts => updateComposerDraft(drafts, conversationKey,
      draft => updatePendingPhase(draft, commandId, 'dispatched')).drafts)
    args.draftStore.flushDrafts()
    return { status: 'sent', conversation, ...(preparedWorkspace ? { preparedWorkspace } : {}) }
  } catch (error) {
    args.draftStore.update(drafts => updateComposerDraft(drafts, conversationKey,
      draft => updatePendingPhase(draft, commandId, 'unknown')).drafts)
    args.draftStore.flushDrafts()
    return { status: 'unknown', conversation, reason: messageOf(error), ...(preparedWorkspace ? { preparedWorkspace } : {}) }
  }
}
