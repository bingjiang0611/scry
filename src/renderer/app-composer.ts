import type { AppView } from './app-types'
import { useCallback, useEffect, useLayoutEffect, type MutableRefObject, type RefObject, type Dispatch, type SetStateAction } from 'react'
import type { SlashCmd, TraceEvent } from '@shared/trace'
import type { RendererSteerEvidence } from './steer'
import type { AgentStartRequest } from '@shared/runtime'
import type { useAgentSession } from './hooks/useAgentSession'
import type { useIntegrations } from './hooks/useIntegrations'
import type { QueuedPrompt, DraftAttachment, SessionPromptQueues } from './app-model'
import type { createComposerDraftStore } from './composer-drafts'
import type { useChatNavigation } from './hooks/useChatNavigation'
import { runtimeProviderForAgentId } from '@shared/runtime'
import { useAppSlashCommands } from './hooks/useAppSlashCommands'
import { shouldQueuePrompt, commitDraftOnDispatch, inputAfterSuccessfulSubmit, inputAfterFailedSubmit, attachmentsAfterFailedSubmit } from './app-model'
import { chatBottomStickinessAfterScroll, observeChatBottomLayout, scrollChatToBottomIfNeeded } from './chat-scroll'
import { attachmentsAfterSuccessfulSubmit, fileToDraftAttachment, clipboardAttachmentToDraft, inputAttachments } from './composer-drafts'
import { requestDockBadgePermission } from './dock-badge-permission'
import { useAppPromptStart } from './hooks/useAppPromptStart'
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
  movedQueuedPromptId: string | null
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
  clearDraftAttachments: () => void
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
  migrateRightSurface: (from: string, to: string) => void
  shouldStickToBottomRef: MutableRefObject<boolean>
  openingSessionBottomRef: MutableRefObject<boolean>
  queuedStartPendingRef: MutableRefObject<boolean>
  queuedStartInFlightRef: MutableRefObject<boolean>
  queuedDrainGenerationRef: MutableRefObject<number>
  queueKeyRef: MutableRefObject<string>
  pausedQueuedPromptsRef: MutableRefObject<Set<string>>
  steerInFlightRef: MutableRefObject<Set<string>>
  queuedPrompts: QueuedPrompt[]
  setQueuedPrompts: Dispatch<SetStateAction<QueuedPrompt[]>>
  setSessionPromptQueues: Dispatch<SetStateAction<SessionPromptQueues>>
  sessionPromptQueues: SessionPromptQueues
  editingQueuedPromptId: string | null
  setEditingQueuedPromptId: Dispatch<SetStateAction<string | null>>
  setMovedQueuedPromptId: Dispatch<SetStateAction<string | null>>
  steerEvidenceByMessageId: ReadonlyMap<string, RendererSteerEvidence>
}

export function useAppComposer(context: AppComposerContext) {
  const { slashCmds, slashReason, slashLoading, slashSel, setSlashSel, slashHidden, setSlashHidden, slashToken, slashOpen, retrySlash, refreshSlashCatalog } = context.slash

  const { view, cwd, viewRef, setView, switchingAgentRef, EMPTY_DRAFT_ATTACHMENTS, draftStore, draftKey, session, integrations, chatNavigation, scrollRef, taRef, selectedProviderSessionId,
    sessionLoading, sendBlockedReason, setComposerError, setComposerSubmitting, setInput, setDraftAttachments,
    clearDraftAttachments, draftStartPendingRef, activeSessionIdRef, cwdRef,
    shouldStickToBottomRef, openingSessionBottomRef,
    queuedStartPendingRef, queuedPrompts, editingQueuedPromptId, setEditingQueuedPromptId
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

  useEffect(refreshSlashCatalog, [refreshSlashCatalog])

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
    if (shouldQueuePrompt(session.busy, queuedPrompts.length, queuedStartPendingRef.current)) {
      const request = currentRunRequest()
      setComposerError(null)
      // D1: the queue is the host's. A message sent while the session is busy is submitted with the
      // queue claim, so it survives a refresh, a daemon restart and is visible to every client. The
      // window no longer keeps its own copy — the panel reads the host's answer.
      setInput('')
      clearDraftAttachments()
      setSlashHidden(true)
      if (editingQueuedPromptId) {
        // An edit of a host queue entry saves the new text to that same entry instead of appending.
        const editedRunId = editingQueuedPromptId
        setEditingQueuedPromptId(null)
        if (typeof window.scry.editQueuedRun === 'function') {
          void window.scry.editQueuedRun({ runId: editedRunId, prompt: text }).then(
            (answer) => { if (!answer.ok) setComposerError(QUEUE_COPY.hostWriteRefused(answer.reason ?? '')) },
            (error: unknown) => setComposerError(ipcErrorMessage(error))
          )
          return
        }
        setComposerError(QUEUE_COPY.hostQueueUnavailable)
        return
      }
      void startPrompt(text, attachments, { ...request, dispatchMode: 'queue' }).catch((error) => {
        setComposerError(ipcErrorMessage(error))
        setInput((current) => (current ? current : text))
      })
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
