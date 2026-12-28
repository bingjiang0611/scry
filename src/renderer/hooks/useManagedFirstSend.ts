import type { Dispatch, MutableRefObject, RefObject, SetStateAction } from 'react'
import { useCallback } from 'react'
import type { AgentInputAttachment, AgentStartRequest } from '@shared/runtime'
import type { ConversationSummary } from '@shared/conversation-api'
import { UNBOUND_CHAT_CWD } from '@shared/unbound-chat'
import type { AppView } from '../app-types'
import type { DraftAttachment } from '../app-model'
import type { ComposerDraftStore } from '../composer-drafts'
import type { useIntegrations } from './useIntegrations'
import { conversationTarget } from '../conversation-handoff'
import {
  conversationDraftKey, conversationModelKey, prepareWorkspaceWithReceipt, runManagedFirstSend
} from '../managed-first-send'
import { workspaceForFirstSend } from '../workspace-drafts'

export interface ManagedFirstSendContext {
  draftStore: ComposerDraftStore
  draftKey: string
  integrations: ReturnType<typeof useIntegrations>
  setCwd: (cwd: string | null) => void
  setView: Dispatch<SetStateAction<AppView>>
  viewRef: MutableRefObject<AppView>
  selectSessionId: (id: string | null) => void
  setLogicalConversation: (conversation: ConversationSummary) => void
  setConversationAgent: (agentId: string | undefined) => void
  setConversationError: Dispatch<SetStateAction<string | undefined>>
  migrateRightSurface: (from: string, to: string) => void
  loadProjects: () => void
  sessionSelectionSeqRef: MutableRefObject<number>
  cwdRef: MutableRefObject<string | null>
  setComposerError: Dispatch<SetStateAction<string | null>>
  taRef: RefObject<HTMLTextAreaElement>
}

export interface ManagedFirstSendInput {
  prompt: string
  attachments: AgentInputAttachment[]
  draftAttachments: DraftAttachment[]
  request: Omit<AgentStartRequest, 'prompt' | 'attachments'>
}

/** First send of a blank local new session: one managed conversation, no legacy App session. */
export function useManagedFirstSend(context: ManagedFirstSendContext) {
  const {
    draftStore, draftKey, integrations, setCwd, setView, viewRef, selectSessionId,
    setLogicalConversation, setConversationAgent, setConversationError, migrateRightSurface,
    loadProjects, sessionSelectionSeqRef, cwdRef, setComposerError, taRef
  } = context

  return useCallback(async (input: ManagedFirstSendInput): Promise<void> => {
    const selectedCwd = input.request.cwd ?? cwdRef.current
    const draft = draftStore.getSnapshot().get(draftKey)
    let workspace
    try {
      // A workspace intent belongs to a selected project; an unbound chat never prepares or
      // reuses one, so the draft's intent must not cross into it.
      workspace = selectedCwd ? workspaceForFirstSend(draft?.workspace, input.request) : undefined
    } catch (error) {
      setComposerError(error instanceof Error ? error.message : String(error))
      return
    }
    let target
    try {
      target = conversationTarget(integrations.selectedId, integrations.runControls, integrations.agents)
    } catch (error) {
      setComposerError(error instanceof Error ? error.message : String(error))
      return
    }
    const outcome = await runManagedFirstSend({
      api: window.scry.conversations,
      draftStore,
      sourceDraftKey: draftKey,
      cwd: selectedCwd || UNBOUND_CHAT_CWD,
      ...(workspace ? { workspace, prepareWorkspace: (selection, targetCwd) => prepareWorkspaceWithReceipt(targetCwd, selection) } : {}),
      target,
      prompt: input.prompt,
      attachments: input.attachments,
      draftAttachments: input.draftAttachments
    })
    if (outcome.status === 'not-prepared') {
      if (!outcome.cancelled) setComposerError(outcome.reason)
      return
    }
    if (outcome.status === 'not-sent') {
      setComposerError(outcome.reason)
      loadProjects()
      return
    }
    const conversation = outcome.conversation
    const key = conversationDraftKey(conversation)
    integrations.rememberSessionModel(conversationModelKey(conversation, target), { model: input.request.model, effort: input.request.effort })
    // A retained workbench owns its cwd, including any live terminal. Leave it
    // with the original draft when a first send bound a different worktree.
    if (!outcome.preparedWorkspace || outcome.preparedWorkspace.cwd === selectedCwd) migrateRightSurface(draftKey, key)
    sessionSelectionSeqRef.current += 1
    selectSessionId(null)
    setCwd(selectedCwd ? conversation.cwd : null)
    setConversationAgent(integrations.selectedId)
    setConversationError(undefined)
    setLogicalConversation(conversation)
    viewRef.current = 'conversation'
    setView('conversation')
    setComposerError(null)
    loadProjects()
    requestAnimationFrame(() => taRef.current?.focus())
  }, [
    draftStore, draftKey, integrations, setCwd, setView, viewRef, selectSessionId, setLogicalConversation,
    setConversationAgent, setConversationError, migrateRightSurface, loadProjects, sessionSelectionSeqRef,
    cwdRef, setComposerError, taRef
  ])
}
