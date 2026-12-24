import { useCallback, useRef, useState } from 'react'
import type { ConversationApi, ConversationPage, ConversationSendRequest } from '@shared/conversation-api'
import type { AgentInputAttachment } from '@shared/runtime'
import { CONVERSATION_COPY } from '../constants/conversation-copy'
import { updateComposerDraft, type ComposerDraftAttachment, type ComposerDraftStore,
  type ComposerPendingSubmission } from '../composer-drafts'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import {
  continuePendingSubmission, removeUnknownReceipt, resolvePendingSubmission, runSubmission,
  settlePendingSubmission, type PendingResolution
} from '../composer-pending'
import { readReceiptTurns } from '../receipt-lookup'

const message = ipcErrorMessage

export interface ConversationSubmission {
  /** Matching pending receipt of this draft, if any. Its content is the durable copy. */
  pending?: ComposerPendingSubmission
  pendingHealth?: PendingResolution
  working: boolean
  /** Explicit send of the editable draft, or of a replaced known-not-sent original. */
  submit: (options?: SubmitOptions) => Promise<void>
  /** Read-only check of the exact command id; never dispatches. */
  checkPending: () => Promise<PendingResolution | undefined>
  continuePending: () => Promise<void>
  /** Settles against an already-read page for exactly this command id. */
  settlePending: (commandId: string, turns: ConversationPage['turns']) => void
  dismissReceipt: (commandId: string) => void
}

export interface SubmitOptions {
  /** Known-not-sent original this send replaces; only that receipt is cleared. */
  replaceCommandId?: string
  content?: { prompt: string; attachments: ComposerDraftAttachment[] }
  preserveDraft?: boolean
}

/** Known-not-sent content, resent only after the user explicitly asks for it. */
export function resendContent(pending: ComposerPendingSubmission): SubmitOptions {
  return { replaceCommandId: pending.commandId,
    content: { prompt: pending.prompt, attachments: pending.attachments } }
}

/**
 * Instance-owned submission state for one conversation draft key.
 *
 * The exact prompt, images and command identity move into the bounded draft entry and
 * must be durable before any send IPC. A lost reply keeps that entry as `unknown` and
 * is resolved by reading the authoritative record. Explicit continuation reuses the
 * frozen command and content; it never invents a new command or assumes `not_sent`.
 */
export function useConversationSubmission({ api, draftStore, draftKey, prepare,
  mounted, onError, onNotice, onSubmitted }: {
  api: ConversationApi
  draftStore: ComposerDraftStore
  draftKey: string
  /** Revision recorded with the receipt for provenance; the host re-verifies it. */
  prepare: (prompt: string, attachments: AgentInputAttachment[], commandId: string) => Promise<ConversationSendRequest>
  mounted: { current: boolean }
  onError: (error: string | undefined) => void
  onNotice: (notice: string | undefined) => void
  onSubmitted: () => void
}): ConversationSubmission {
  const busy = useRef(false)
  // Every explicit send takes the next sequence; a result from an older sequence (or a
  // closed view) may not write this child's draft entry any more.
  const sequence = useRef(0)
  const [working, setWorking] = useState(false)
  const [health, setHealth] = useState<PendingResolution>()
  const pending = draftStore.getSnapshot().get(draftKey)?.pending

  const settlePending = useCallback((commandId: string, turns: ConversationPage['turns']): void => {
    const before = draftStore.getSnapshot().get(draftKey)
    const hadPending = before?.pending?.commandId === commandId
    const hadReceipt = before?.receipts?.some(receipt => receipt.commandId === commandId) ?? false
    const resolution = settlePendingSubmission({ draftStore, draftKey, commandId, turns })
    if (!resolution) return
    if (hadPending) setHealth(resolution)
    if (resolution.kind === 'accepted' && (hadPending || hadReceipt)) onNotice(CONVERSATION_COPY.pendingSettledAccepted)
    else if (resolution.kind === 'unknown' && hadPending) onNotice(CONVERSATION_COPY.pendingUnknownReceipt(resolution.reason ?? ''))
  }, [draftKey, draftStore, onNotice])

  const dismissReceipt = useCallback((commandId: string): void => {
    draftStore.update(drafts => updateComposerDraft(drafts, draftKey,
      draft => removeUnknownReceipt(draft, commandId)).drafts)
    draftStore.flushDrafts()
  }, [draftKey, draftStore])

  const checkPending = useCallback(async (): Promise<PendingResolution | undefined> => {
    const draft = draftStore.getSnapshot().get(draftKey)
    const current = draft?.pending
    const receipts = draft?.receipts ?? []
    if (!current && receipts.length === 0) return undefined
    const read = (conversationId: string, beforeOrdinal?: number) => api.read(conversationId, beforeOrdinal)
    try {
      let currentTurns: ConversationPage['turns'] = []
      if (current) {
        currentTurns = await readReceiptTurns(read, current.conversationId, current.commandId)
        settlePending(current.commandId, currentTurns)
      }
      for (const receipt of receipts) {
        if (receipt.commandId === current?.commandId) continue
        const turns = await readReceiptTurns(read, receipt.conversationId, receipt.commandId)
        settlePending(receipt.commandId, turns)
      }
      return current ? resolvePendingSubmission(current, currentTurns) : undefined
    } catch (error) {
      if (mounted.current) {
        setHealth(undefined)
        onError(CONVERSATION_COPY.pendingCheckFailed(message(error)))
      }
      return undefined
    }
  }, [api, draftKey, draftStore, mounted, onError, settlePending])

  const submit = useCallback(async (options?: SubmitOptions): Promise<void> => {
    if (busy.current || !mounted.current) return
    const draft = draftStore.getSnapshot().get(draftKey)
    const input = options?.content ?? { prompt: draft?.input ?? '', attachments: draft?.attachments ?? [] }
    if (!input.prompt.trim() && input.attachments.length === 0) return
    const mine = ++sequence.current
    busy.current = true
    setWorking(true)
    setHealth(undefined)
    onError(undefined)
    onNotice(undefined)
    try {
      const result = await runSubmission({
        draftStore, draftKey, prepare,
        send: request => api.send(request),
        input: {
          ...input,
          ...(options?.replaceCommandId ? { replaceCommandId: options.replaceCommandId } : {}),
          ...(options?.preserveDraft ? { preserveDraft: true } : {})
        },
        isActive: () => mounted.current && sequence.current === mine
      })
      if (!mounted.current || sequence.current !== mine) return
      if (result.status === 'aborted') return
      if (result.status === 'sent') {
        onNotice(result.duplicate ? CONVERSATION_COPY.pendingDuplicate : undefined)
        onSubmitted()
      } else if (result.status === 'unknown') {
        onError(CONVERSATION_COPY.sendRefusal(result.error))
        onNotice(CONVERSATION_COPY.pendingDispatchUnknown)
      } else if (result.status === 'not-sent') {
        // The host proved the input never reached the Provider: say so and offer an
        // explicit resend instead of blocking the receipt as an unknown outcome.
        onError(CONVERSATION_COPY.sendRefusal(result.error))
        onNotice(CONVERSATION_COPY.pendingNotSent)
      } else onError(CONVERSATION_COPY.sendRefusal(result.error))
    } finally {
      busy.current = false
      if (mounted.current) setWorking(false)
    }
  }, [api, draftKey, draftStore, mounted, onError, onNotice, onSubmitted, prepare])

  const continuePending = useCallback(async (): Promise<void> => {
    if (busy.current || !mounted.current || health?.kind !== 'absent') return
    const mine = ++sequence.current
    busy.current = true
    setWorking(true)
    onError(undefined)
    onNotice(undefined)
    try {
      const result = await continuePendingSubmission({ draftStore, draftKey, send: request => api.send(request) })
      if (!mounted.current || sequence.current !== mine || result.status === 'aborted') return
      if (result.status === 'sent') {
        setHealth(undefined)
        onSubmitted()
      } else {
        onError(CONVERSATION_COPY.sendRefusal(result.error))
        onNotice(CONVERSATION_COPY.pendingDispatchUnknown)
      }
    } finally {
      busy.current = false
      if (mounted.current) setWorking(false)
    }
  }, [api, draftKey, draftStore, health, mounted, onError, onNotice, onSubmitted])

  return { pending, pendingHealth: health, working, submit, checkPending, continuePending, settlePending, dismissReceipt }
}
