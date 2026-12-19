import type { ComponentProps, Dispatch, ReactNode, RefObject, SetStateAction } from 'react'
import type { useAgentSession } from './hooks/useAgentSession'
import type { useIntegrations } from './hooks/useIntegrations'
import type { useChatNavigation } from './hooks/useChatNavigation'
import type { ComposerDraftStore } from './composer-drafts'
import type { DraftAttachment, SessionEvidenceGap } from './app-model'
import type { useWorkspaceState } from './hooks/useWorkspaceState'
import type { Turn } from './format'
import type { SlashCmd } from '@shared/trace'
import { LOCAL_MACHINE } from './components/LocationPicker'
import { SessionChatView } from './components/ChatView'
import { COMPOSER_BLOCKED_COPY } from './constants/copy'

import type { HostQueueState } from './hooks/useHostQueue'

export interface AppChatPropsContext {
  draftStore: ComposerDraftStore
  workspaceContext?: ReactNode
  workspaceAttentionItems?: import('./components/chat-view/composer-attention').ComposerAttentionItem[]
  workspaceSendLabel?: string
  workspaceBlockedReason?: string
  workspaceSetup?: import('./components/chat-view/types').WorkspaceSetupState | null
  draftKey: string
  session: ReturnType<typeof useAgentSession>
  scrollRef: RefObject<HTMLDivElement>
  taRef: RefObject<HTMLTextAreaElement>
  cwd: string | null
  workspaceRoots: string[]
  recent: ReturnType<typeof useWorkspaceState>['recent']
  integrations: ReturnType<typeof useIntegrations>
  switchingAgent: boolean
  composerSubmitting: boolean
  sessionLoading: boolean
  activeSessionId: string | null
  sendBlockedReason: string | null | undefined
  sessionWorkspaceMissing: boolean
  composerError: string | null
  providerSendBlockedReason: string | null
  providerCompatibilityIssue: string | null | undefined
  sessionCacheVisible: boolean
  /** D1: what the host is holding for this session; undefined never mounts the panel. */
  hostQueue?: HostQueueState
  hostQueueRelease?: { releasingRunId: string | null; releaseError: string | null; release: (runId: string) => void }
  hostQueueActions?: import('./components/chat-view/HostQueuePanel').HostQueueActions
  restartContinue?: import('./hooks/useHostQueue').RestartContinueState
  activeEvidenceGap: SessionEvidenceGap | null
  retryHistory?: () => void
  draftAttachments: DraftAttachment[]
  /** D1: the host entry whose text is in the composer, and the way out of that edit. */
  editingQueuedRunId: string | null
  onCancelQueuedRunEdit: () => void
  /** The live run's own answer about steering, when it cannot steer at all. */
  steerBlockedReason: string | null
  slashOpen: boolean
  slashLoading: boolean
  slashCmds: SlashCmd[]
  slashReason: string | null
  slashSel: number
  focusedTurnRunId: string | null
  chatNavigation: ReturnType<typeof useChatNavigation>
  addPastedImages: (files: File[]) => Promise<void>
  addClipboardImage: () => Promise<void>
  pickSlash: (cmd: SlashCmd) => void
  send: () => Promise<void>
  stopRun: () => Promise<void>
  loadOlderTurns: () => Promise<void>
  historyOlderLoading: boolean
  openTurnDiffReview: (turn: { runId: string; userText: string }, diff: import('@shared/trace').TurnDiffSnapshot, path?: string) => void
  forkConversationTurn: (turn: Turn) => Promise<void>
  openWorkspaceFile: (target: import('./workspace-links').WorkspaceFileTarget) => void
  selectChatAgent: (id: string) => void
  setInput: Dispatch<SetStateAction<string>>
  setComposerError: Dispatch<SetStateAction<string | null>>
  setSlashHidden: Dispatch<SetStateAction<boolean>>
  setSlashSel: Dispatch<SetStateAction<number>>
  chooseFolder: ReturnType<typeof useWorkspaceState>['chooseFolder']
  unbindProject: () => Promise<void>
  pickRecent: (cwd: string) => Promise<void>
  removeRecentFolder: ReturnType<typeof useWorkspaceState>['removeRecentFolder']
  renderLocationPicker: (current: import('./components/LocationPicker').ExecutionLocation) => (menu: { open: boolean; onOpenChange: (open: boolean) => void }) => JSX.Element
  retrySlash: () => void
  removeDraftAttachment: (id: string) => void
  slashHidden: boolean
}

export function createAppChatProps(context: AppChatPropsContext): ComponentProps<typeof SessionChatView> {
  const { workspaceContext, workspaceAttentionItems, workspaceSendLabel, workspaceBlockedReason, workspaceSetup, draftStore, draftKey, session, scrollRef, taRef, cwd, workspaceRoots, recent, integrations, switchingAgent,
    composerSubmitting, sessionLoading, activeSessionId, sendBlockedReason, sessionWorkspaceMissing, composerError, providerSendBlockedReason,
    sessionCacheVisible, hostQueue, hostQueueRelease, hostQueueActions, restartContinue, activeEvidenceGap, retryHistory, draftAttachments,
    editingQueuedRunId, onCancelQueuedRunEdit, steerBlockedReason, slashOpen, slashLoading,
    slashCmds, slashReason, slashSel, focusedTurnRunId, chatNavigation, addPastedImages, addClipboardImage, pickSlash, send,
    stopRun, loadOlderTurns, historyOlderLoading, openTurnDiffReview, forkConversationTurn, openWorkspaceFile, selectChatAgent,
    setInput, setComposerError, setSlashHidden, setSlashSel, chooseFolder, unbindProject, pickRecent, removeRecentFolder,
    renderLocationPicker, retrySlash, removeDraftAttachment, slashHidden } = context

  const chatProps: ComponentProps<typeof SessionChatView> = {
    draftStore,
    draftKey,
    turns: session.turns,
    selectedId: session.selected?.id ?? null,
    scrollRef,
    textareaRef: taRef,
    cwd,
    workspaceRoots,
    recent,
    agents: integrations.agents,
    selectedAgentId: integrations.selectedId,
    agentLocked: switchingAgent || composerSubmitting || session.busy || sessionLoading,
    hasSelectedSession: activeSessionId != null,
    runControls: integrations.runControls,
    runControlCatalog: integrations.runControlCatalog,
    runControlsLoading: integrations.runControlsLoading,
    runControlsReason: integrations.runControlCapability?.reason,
    workspaceContext, workspaceSendLabel, workspaceSetup,
    attentionItems: workspaceAttentionItems,
    sendBlockedReason: sendBlockedReason ?? workspaceBlockedReason,
    showSendBlockedReason: sessionWorkspaceMissing,
    composerError,
    detectionIssue: integrations.agentsScanError ?? (
      providerSendBlockedReason && providerSendBlockedReason !== COMPOSER_BLOCKED_COPY.scanning
        ? providerSendBlockedReason
        : null
    ),
    detectionRetrying: integrations.detectionRetrying,
    onRetryDetection: () => { setComposerError(null); integrations.retryDetection() },
    submitting: composerSubmitting || switchingAgent,
    sessionLoading,
    sessionCacheVisible,
    ...(hostQueue === undefined ? {} : { hostQueue }),
    ...(hostQueueRelease === undefined ? {} : { hostQueueRelease }),
    ...(hostQueueActions === undefined ? {} : { hostQueueActions }),
    ...(restartContinue === undefined ? {} : { restartContinue }),
    sessionEvidenceGap: activeEvidenceGap ? { ...activeEvidenceGap, retry: retryHistory,
      retrying: activeEvidenceGap.status === 'error' && sessionLoading } : null,
    busy: session.busy,
    // G6: 倒回对话 is offered per turn, so the view only learns that the host can serve it at all.
    rewindAvailable: true,
    draftAttachments,
    editingQueuedRunId,
    onCancelQueuedRunEdit,
    steerBlockedReason,
    slashOpen,
    slashLoading,
    slashCmds,
    slashReason,
    slashSel,
    pendingQuestions: session.pendingQuestions,
    stopStates: session.stopStates,
    stopRequest: session.stopRequest,
    historyWindow: session.historyWindow,
    historyOlderLoading,
    onLoadOlderTurns: () => { void loadOlderTurns() },
    traceHealth: session.traceHealth,
    focusedTurnRunId,
    scrollNavigation: chatNavigation,
    onSelect: session.setSelected,
    onOpenDiff: sessionWorkspaceMissing ? undefined : openTurnDiffReview,
    onForkTurn: sessionWorkspaceMissing ? undefined : forkConversationTurn,
    onOpenFile: sessionWorkspaceMissing ? undefined : openWorkspaceFile,
    onAnswerQuestion: session.answerQuestion,
    onInput: value => {
      setInput(value)
      if (composerError !== null) setComposerError(null)
      if (slashHidden) setSlashHidden(false)
    },
    onChooseFolder: chooseFolder,
    onUnbindProject: unbindProject,
    onPickRecent: pickRecent,
    onRemoveRecent: removeRecentFolder,
    renderLocationPicker: renderLocationPicker({ machineId: LOCAL_MACHINE, cwd }),
    onRetrySlash: retrySlash,
    onPickSlash: pickSlash,
    onSlashSel: setSlashSel,
    onHideSlash: () => setSlashHidden(true),
    onSend: async () => {
      if (workspaceBlockedReason) { setComposerError(workspaceBlockedReason); return }
      await send()
    },
    onStop: stopRun,
    onPasteImages: addPastedImages,
    onPasteClipboardImage: addClipboardImage,
    onRemoveDraftAttachment: removeDraftAttachment,
    onSelectAgent: selectChatAgent,
    onAddPiAgent: integrations.addPiProfile,
    onRemovePiAgent: integrations.removePiProfile,
    onRunModel: integrations.setRunModel,
    onRunEffort: integrations.setRunEffort,
    onOpenRunControls: menu => { if (menu !== 'agent') integrations.refreshRunControls() },
    onPermissionMode: integrations.setPermissionMode,
    onRescan: integrations.rescan,
    agentsScanning: integrations.agentsScanning || !integrations.agentsHydrated,
    agentsScanFailed: Boolean(integrations.agentsScanError)
  }
  return chatProps
}
