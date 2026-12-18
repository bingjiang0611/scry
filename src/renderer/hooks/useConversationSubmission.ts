import { useCallback, useEffect, useRef, useState } from 'react'
import type { ConversationApi, ConversationPage, ConversationSendRequest } from '@shared/conversation-api'
import type { AgentInputAttachment } from '@shared/runtime'
import { CONVERSATION_COPY } from '../constants/conversation-copy'
import { updateComposerDraft, type ComposerDraftAttachment, type ComposerDraftStore,
  type ComposerPendingSubmission } from '../composer-drafts'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import {
  continuePendingSubmission, resolvePendingSubmission, restorePendingToDraft, runSubmission, settlePendingSubmission,
  type PendingResolution
} from '../composer-pending'

const message = ipcErrorMessage

export interface ConversationSubmission {
  /** Matching pending receipt of this draft, if any. */
  pending?: ComposerPendingSubmission
  pendingHealth?: PendingResolution
  working: boolean
  /** Explicit send of the editable draft. */
  submit: (options?: SubmitOptions) => Promise<void>
  /** Read-only check of the exact command id; never dispatches. */
  checkPending: () => Promise<PendingResolution | undefined>
  continuePending: () => Promise<void>
  /** Settles against an already-read page for exactly this command id. */
  settlePending: (commandId: string, turns: ConversationPage['turns']) => void
}

export interface SubmitOptions {
  /** Known-not-sent original this send replaces; only that receipt is cleared. */
  replaceCommandId?: string
  content?: { prompt: string; attachments: ComposerDraftAttachment[] }
}

/** Known-not-sent content, resent only after the user explicitly asks for it. */
export function resendContent(pending: ComposerPendingSubmission): SubmitOptions {
  return { replaceCommandId: pending.commandId,
    content: { prompt: pending.prompt, attachments: pending.attachments } }
}

/**
 * Instance-owned submission state for one conversation draft key.
 *
 * When a send is refused or its reply is lost, the prompt and attachments are restored
 * straight back into the editable composer draft and surfaced via the normal error notice.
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
  const sequence = useRef(0)
  const [working, setWorking] = useState(false)
  const [health, setHealth] = useState<PendingResolution>()
  const pending = draftStore.getSnapshot().get(draftKey)?.pending

  // Dissolve any leftover unconfirmed/not-sent receipt persisted before reload back into the draft.
  useEffect(() => {
    if (busy.current || !pending) return
    if (!pending.notSent && pending.phase !== 'unknown') return
    const commandId = pending.commandId
    draftStore.update(drafts => updateComposerDraft(drafts, draftKey,
      draft => restorePendingToDraft(draft, commandId)).drafts)
    draftStore.flushDrafts()
  }, [draftKey, draftStore, pending])

  const settlePending = useCallback((commandId: string, turns: ConversationPage['turns']): void => {
    const resolution = settlePendingSubmission({ draftStore, draftKey, commandId, turns })
    if (!resolution) return
    setHealth(resolution)
  }, [draftKey, draftStore])

  const checkPending = useCallback(async (): Promise<PendingResolution | undefined> => {
    const current = draftStore.getSnapshot().get(draftKey)?.pending
    if (!current) return undefined
    const commandId = current.commandId
    try {
      const page = await api.read(current.conversationId)
      settlePending(commandId, page.turns)
      return resolvePendingSubmission(current, page.turns)
    } catch (error) {
      if (mounted.current) onError(CONVERSATION_COPY.pendingCheckFailed(message(error)))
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
        input: { ...input, ...(options?.replaceCommandId ? { replaceCommandId: options.replaceCommandId } : {}) },
        isActive: () => mounted.current && sequence.current === mine
      })
      if (!mounted.current || sequence.current !== mine) return
      if (result.status === 'aborted') return
      if (result.status === 'sent') {
        onNotice(result.duplicate ? CONVERSATION_COPY.pendingDuplicate : undefined)
        onSubmitted()
      } else {
        onError(result.error)
      }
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
        onError(result.error)
      }
    } finally {
      busy.current = false
      if (mounted.current) setWorking(false)
    }
  }, [api, draftKey, draftStore, health, mounted, onError, onNotice, onSubmitted])

  return { pending, pendingHealth: health, working, submit, checkPending, continuePending, settlePending }
}
