import type { AppView } from './app-types'
import { useCallback, useEffect, useLayoutEffect, type MutableRefObject, type RefObject, type Dispatch, type SetStateAction } from 'react'
import type { SlashCmd, TraceEvent } from '@shared/trace'
import type { AgentStartRequest } from '@shared/runtime'
import type { useAgentSession } from './hooks/useAgentSession'
import type { useIntegrations } from './hooks/useIntegrations'
import type { DraftAttachment } from './app-model'
import type { createComposerDraftStore } from './composer-drafts'
import type { useChatNavigation } from './hooks/useChatNavigation'
import { runtimeProviderForAgentId } from '@shared/runtime'
import { useAppSlashCommands } from './hooks/useAppSlashCommands'
import { shouldQueuePrompt, commitDraftOnDispatch, inputAfterSuccessfulSubmit, inputAfterFailedSubmit, attachmentsAfterFailedSubmit } from './app-model'
import { chatBottomStickinessAfterScroll, observeChatBottomLayout, scrollChatToBottomIfNeeded } from './chat-scroll'
import { attachmentsAfterSuccessfulSubmit, fileToDraftAttachment, clipboardAttachmentToDraft, inputAttachments } from './composer-drafts'
import { requestDockBadgePermission } from './dock-badge-permission'
import { useAppPromptStart } from './hooks/useAppPromptStart'
import { useManagedFirstSend } from './hooks/useManagedFirstSend'
import { buildAgentStartRequest } from './hooks/useAgentSession-helpers'
import { ipcErrorMessage } from './constants/ipc-error-copy'
import { QUEUE_COPY } from './constants/queue-copy'
import { isWorkspaceStartCancelledError } from '@shared/workspace-selection'

export interface AppComposerContext {
  view: AppView
  cwd: string | null
  setCwd: (cwd: string | null) => void
  loadProjects: () => void
  openWorkspaceRun: (cwd: string, sessionId: string, runId: string) => Promise<void>
  sessionSelectionSeqRef: MutableRefObject<number>
  viewRef: MutableRefObject<AppView>
  setView: Dispatch<SetStateAction<AppView>>
  switchingAgentRef: MutableRefObject<string | undefined>
  EMPTY_DRAFT_ATTACHMENTS: DraftAttachment[]
  draftStore: ReturnType<typeof createComposerDraftStore>
  draftKey: string
  session: ReturnType<typeof useAgentSession>
  integrations: ReturnType<typeof useIntegrations>
  chatNavigation: ReturnType<typeof useChatNavigation>
  scrollRef: RefObject<HTMLDivElement>
  taRef: RefObject<HTMLTextAreaElement>
  selectedProviderSessionId: string | null
  sessionLoading: boolean
  sendBlockedReason: string | null | undefined
  sessionWorkspaceMissing: boolean
  setComposerError: Dispatch<SetStateAction<string | null>>
  setComposerSubmitting: Dispatch<SetStateAction<boolean>>
  setInput: Dispatch<SetStateAction<string>>
  setDraftAttachments: Dispatch<SetStateAction<DraftAttachment[]>>
  setSlashHidden: Dispatch<SetStateAction<boolean>>
  setSlashSel: Dispatch<SetStateAction<number>>
  slash: ReturnType<typeof useAppSlashCommands>
  draftStartPendingRef: MutableRefObject<boolean>
  activeSessionIdRef: MutableRefObject<string | null>
  cwdRef: MutableRefObject<string | null>
  draftContextRef: MutableRefObject<{ providerId: import('@shared/provider').ProviderId; agentProfileId?: string; cwd: string | null }>
  localDraftOwnersRef: MutableRefObject<Map<string, { key: string; providerId: import('@shared/provider').ProviderId; agentProfileId?: string; cwd: string | null }>>
  localRunIdsRef: MutableRefObject<Set<string>>
  localStartsRef: MutableRefObject<Map<string, string>>
  selectSessionId: (id: string | null) => void
  setLogicalConversation: (conversation: import('@shared/conversation-api').ConversationSummary) => void
  setConversationAgent: (agentId: string | undefined) => void
  setConversationError: Dispatch<SetStateAction<string | undefined>>
  migrateRightSurface: (from: string, to: string) => void
  shouldStickToBottomRef: MutableRefObject<boolean>
  openingSessionBottomRef: MutableRefObject<boolean>
  hostQueueDepth: number
  /** D1: a host queue write only becomes visible after the panel reads the host again. */
  refreshHostQueue: () => void
  editingQueuedRunId: string | null
  setEditingQueuedRunId: Dispatch<SetStateAction<string | null>>
}

/** D1: a queued message names the live run it waits behind, so the host queues it in that run's session. */
export function queueBehind(runId: string | null): { queueBehindRunId?: string } {
  return runId ? { queueBehindRunId: runId } : {}
}

export function useAppComposer(context: AppComposerContext) {
  const { slashCmds, slashReason, slashLoading, slashSel, setSlashSel, slashHidden, setSlashHidden, slashToken, slashOpen, retrySlash, refreshSlashCatalog } = context.slash

  const { view, cwd, viewRef, setView, switchingAgentRef, EMPTY_DRAFT_ATTACHMENTS, draftStore, draftKey, session, integrations, chatNavigation, scrollRef, taRef, selectedProviderSessionId,
    sessionLoading, sendBlockedReason, setComposerError, setComposerSubmitting, setInput, setDraftAttachments,
    draftStartPendingRef, activeSessionIdRef, cwdRef,
    shouldStickToBottomRef, openingSessionBottomRef,
    hostQueueDepth, refreshHostQueue, editingQueuedRunId, setEditingQueuedRunId
  } = context

  const pickSlash = (cmd: SlashCmd): void => {
    setInput('/' + cmd.name + ' ')
    setSlashHidden(true)
    taRef.current?.focus()
  }

  useEffect(() => {
    if (view !== 'chat') return
    const el = scrollRef.current
    if (!el) return
    const onScroll = (): void => {
      if (chatNavigation.active.current) return
      shouldStickToBottomRef.current = chatBottomStickinessAfterScroll(
        el,
        openingSessionBottomRef.current
      )
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => el.removeEventListener('scroll', onScroll)
  }, [cwd, view])

  useEffect(() => {
    if (view !== 'chat') return
    const el = scrollRef.current
    if (!el) return
    return observeChatBottomLayout(el, () => openingSessionBottomRef.current || shouldStickToBottomRef.current)
  }, [cwd, selectedProviderSessionId, view])

  useLayoutEffect(() => {
    if (view !== 'chat') return
    const openingSession = openingSessionBottomRef.current
    scrollChatToBottomIfNeeded(
      scrollRef.current,
      openingSession || shouldStickToBottomRef.current
    )
    if (!openingSession || sessionLoading) return

    const frame = requestAnimationFrame(() => {
      if (!openingSessionBottomRef.current || chatNavigation.active.current) return
      scrollChatToBottomIfNeeded(scrollRef.current, true)
      openingSessionBottomRef.current = false
      shouldStickToBottomRef.current = true
    })
    return () => cancelAnimationFrame(frame)
  }, [selectedProviderSessionId, session.turns, sessionLoading, view])

  const openTurnInChat = useCallback(
    (runId: string, ev?: TraceEvent | null, target: 'turn' | 'event' = 'turn'): void => {
      openingSessionBottomRef.current = false
      shouldStickToBottomRef.current = false
      if (ev) session.setSelected(ev)
      if (viewRef.current !== 'conversation') setView('chat')
      chatNavigation.navigate(runId, target === 'event' ? ev?.id : undefined)
    },
    [session.setSelected, chatNavigation.navigate]
  )

  const currentRunRequest = useCallback(
    (): Omit<AgentStartRequest, 'prompt' | 'attachments'> => ({
      cwd: cwdRef.current ?? undefined,
      expectedExternalSessionId: activeSessionIdRef.current,
      providerId: integrations.selectedProviderId,
      agentId: integrations.selectedId,
      agentProfileId: integrations.providerContext.agentProfileId,
      runtimeProvider: runtimeProviderForAgentId(integrations.selectedId),
      model: integrations.runControls.model,
      effort: integrations.runControls.effort,
      permissionMode: integrations.runControls.permissionMode
    }),
    [
      integrations.runControls.effort,
      integrations.runControls.model,
      integrations.runControls.permissionMode,
      integrations.selectedId,
      integrations.selectedProviderId,
      integrations.providerContext.agentProfileId
    ]
  )

  const startPrompt = useAppPromptStart(context, currentRunRequest)
  const startManagedFirstSend = useManagedFirstSend({
    draftStore, draftKey, integrations, setCwd: context.setCwd, setView, viewRef, selectSessionId: context.selectSessionId,
    setLogicalConversation: context.setLogicalConversation, setConversationAgent: context.setConversationAgent,
    setConversationError: context.setConversationError, migrateRightSurface: context.migrateRightSurface,
    loadProjects: context.loadProjects, sessionSelectionSeqRef: context.sessionSelectionSeqRef, cwdRef,
    setComposerError, taRef
  })

  useEffect(() => {
    // Opening the slash menu is the first point the catalog is needed; hidden menus
    // keep session switches free of a Provider probe.
    if (slashOpen) refreshSlashCatalog()
  }, [slashOpen, refreshSlashCatalog])

  useEffect(() => {
    setSlashSel(0)
  }, [slashToken])

  const addPastedImages = useCallback(async (files: File[]): Promise<void> => {
    const next = (await Promise.all(files.map((file, index) => fileToDraftAttachment(file, index)))).filter(
      (attachment): attachment is DraftAttachment => attachment != null
    )
    if (next.length === 0) return
    setDraftAttachments((prev) => [...prev, ...next])
  }, [setDraftAttachments])

  const addClipboardImage = useCallback(async (): Promise<void> => {
    const attachment = await window.scry.clipboardImage()
    if (!attachment) return
    setDraftAttachments((prev) => [...prev, clipboardAttachmentToDraft(attachment)])
  }, [setDraftAttachments])

  const send = async (): Promise<void> => {
    if (switchingAgentRef.current) return
    const draft = draftStore.getSnapshot().get(draftKey)
    const input = draft?.input ?? ''
    const draftAttachments = draft?.attachments ?? EMPTY_DRAFT_ATTACHMENTS
    const text = input.trim()
    const attachments = inputAttachments(draftAttachments)
    if (!text && attachments.length === 0) return
    if (draftStartPendingRef.current || sessionLoading) return
    if (sendBlockedReason) {
      setComposerError(sendBlockedReason)
      return
    }
    void requestDockBadgePermission()
    const firstRequest = currentRunRequest()
    if (viewRef.current === 'chat' && firstRequest.expectedExternalSessionId === null) {
      setComposerError(null)
      draftStartPendingRef.current = true
      setComposerSubmitting(true)
      setSlashHidden(true)
      try {
        await startManagedFirstSend({ prompt: text, attachments, draftAttachments, request: firstRequest })
      } catch (error) {
        setComposerError(ipcErrorMessage(error))
      } finally {
        draftStartPendingRef.current = false
        setComposerSubmitting(false)
      }
      return
    }
    if (shouldQueuePrompt(session.busy, hostQueueDepth)) {
      const request = { ...currentRunRequest(), ...queueBehind(session.currentRunId) }
      setComposerError(null)
      // D1: the queue is the host's. A message sent while the session is busy is submitted with the
      // queue claim, so it survives a refresh, a daemon restart and is visible to every client. The
      // window keeps no copy of its own: it clears the draft only once the host accepted the entry,
      // and asks the host again to show the queue it now holds.
      if (editingQueuedRunId) {
        // An edit of a host queue entry saves the new text to that same entry instead of appending.
        const editedRunId = editingQueuedRunId
        if (typeof window.scry.editQueuedRun !== 'function') {
          setComposerError(QUEUE_COPY.hostQueueUnavailable)
          return
        }
        setEditingQueuedRunId(null)
        setInput('')
        setSlashHidden(true)
        void window.scry.editQueuedRun({ runId: editedRunId, prompt: text }).then(
          (answer) => {
            if (answer.ok) { refreshHostQueue(); return }
            // The host refused, so the entry still holds the old text: give the edit back rather
            // than leave the composer empty and the change lost.
            setComposerError(QUEUE_COPY.hostWriteRefused(answer.reason ?? ''))
            setEditingQueuedRunId(editedRunId)
            setInput(text)
          },
          (error: unknown) => {
            setComposerError(ipcErrorMessage(error))
            setEditingQueuedRunId(editedRunId)
            setInput(text)
          }
        )
        return
      }
      const queuedInput = input
      const queuedAttachments = draftAttachments
      const queuedIds = new Set(queuedAttachments.map((attachment) => attachment.id))
      setSlashHidden(true)
      // D1: a queued message is an entry in the host's queue, not a turn this window started, so it
      // is submitted directly and the transcript learns about it when the host dispatches it.
      const queuedRequest = buildAgentStartRequest(text, { ...request, attachments, dispatchMode: 'queue' })
      if (!queuedRequest) return
      const commitQueued = (): void => {
        refreshHostQueue()
        setInput((current) => inputAfterSuccessfulSubmit(current, queuedInput))
        setDraftAttachments((current) => attachmentsAfterSuccessfulSubmit(current, queuedIds))
        for (const attachment of queuedAttachments) {
          if (attachment.previewUrl.startsWith('blob:')) URL.revokeObjectURL(attachment.previewUrl)
        }
      }
      try {
        // The clear happens in this tick, like the immediate path: `setInput` writes through the draft
        // key of this render, so clearing in a later callback could land on the next session's draft
        // and leave this one holding the text the queue already accepted.
        await commitDraftOnDispatch(async () => { await window.scry.start(queuedRequest) }, commitQueued)
      } catch (error) {
        // Nothing was queued, so the message and its attachments go back to the composer.
        setInput((current) => inputAfterFailedSubmit(current, queuedInput))
        setDraftAttachments((current) => attachmentsAfterFailedSubmit(current, queuedAttachments))
        setComposerError(ipcErrorMessage(error))
      }
      return
    }
    const originalInput = input
    const submittedAttachments = draftAttachments
    const submittedIds = new Set(submittedAttachments.map((attachment) => attachment.id))
    setComposerError(null)
    draftStartPendingRef.current = true
    setComposerSubmitting(true)
    try {
      const commit = (): void => {
        setInput((current) => inputAfterSuccessfulSubmit(current, originalInput))
        setDraftAttachments((current) => attachmentsAfterSuccessfulSubmit(current, submittedIds))
        setSlashHidden(true)
      }
      if (draft?.workspace && activeSessionIdRef.current === null) {
        await startPrompt(text, attachments)
        commit()
      } else {
        await commitDraftOnDispatch(() => startPrompt(text, attachments), commit)
      }
      for (const attachment of submittedAttachments) {
        if (attachment.previewUrl.startsWith('blob:')) URL.revokeObjectURL(attachment.previewUrl)
      }
    } catch (error) {
      setInput((current) => inputAfterFailedSubmit(current, originalInput))
      setDraftAttachments((current) => attachmentsAfterFailedSubmit(current, submittedAttachments))
      if (!isWorkspaceStartCancelledError(error)) setComposerError(ipcErrorMessage(error))
    } finally {
      draftStartPendingRef.current = false
      setComposerSubmitting(false)
    }
  }
  return { pickSlash, addPastedImages, addClipboardImage, send, openTurnInChat, slashCmds, slashReason, slashLoading, slashSel, setSlashSel, slashHidden, setSlashHidden, slashToken, slashOpen, retrySlash, refreshSlashCatalog }
}
