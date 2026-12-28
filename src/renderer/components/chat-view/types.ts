import type { ReactNode, RefObject } from 'react'
import type { HostQueueState } from '../../hooks/useHostQueue'
import type { HostQueueActions } from './HostQueuePanel'
import type { ComposerAttentionItem } from './composer-attention'
import type { TraceEvent, SlashCmd, TurnDiffSnapshot } from '@shared/trace'
import type {
  AgentModelRef,
  AgentPermissionMode,
  AgentQuestionRequest,
  AgentQuestionResponse,
  AgentRunControlCatalog,
  AgentRunControls,
  AgentStopState
} from '@shared/runtime'
import type { DetectedAgent } from '../../env'
import type { Turn } from '../../format'
import type { DraftAttachment } from '../../App'
import type { RemoteQueuedPrompt } from '../../remote-prompt-queue'
import type { WorkspaceFileTarget } from '../../workspace-links'
import type { SessionHistoryWindow, TraceLiveHealth } from '../../hooks/useAgentSession'
import type { ComposerDraftStore } from '../../composer-drafts'
import type { StopRequest } from '../../run-stop-status'
import type { WorkspacePrepareProgress } from '@shared/workspace-selection'
import type { AgentInputAttachment } from '@shared/runtime'

export interface WorkspaceSetupState {
  progress: WorkspacePrepareProgress
  prompt?: string
  attachments?: AgentInputAttachment[]
  cancelling?: boolean
  onCancel?: () => void
}

export interface ChatViewProps {
  turns: Turn[]
  selectedId: string | null
  scrollRef: RefObject<HTMLDivElement>
  textareaRef: RefObject<HTMLTextAreaElement>
  cwd: string | null
  workspaceRoots?: readonly string[]
  recent: string[]
  agents: DetectedAgent[]
  selectedAgentId: string
  agentLocked?: boolean
  hasSelectedSession?: boolean
  runControls: AgentRunControls
  runControlCatalog: AgentRunControlCatalog
  runControlsLoading?: boolean
  runControlsReason?: string | null
  input: string
  composerScopeKey?: string
  sendBlockedReason?: string | null
  showSendBlockedReason?: boolean
  composerError?: string | null
  detectionIssue?: string | null
  detectionRetrying?: boolean
  onRetryDetection?: () => void
  submitting?: boolean
  sessionLoading?: boolean
  transcriptPending?: boolean
  sessionCacheVisible?: boolean
  /** D1: the host's queue for this session; the composer shows it instead of any window-local list. */
  hostQueue?: HostQueueState
  /** D1: the release action for a held entry; absent means the panel stays read-only. */
  hostQueueRelease?: { releasingRunId: string | null; releaseError: string | null; release: (runId: string) => void }
  hostQueueActions?: HostQueueActions
  /** D1: the host queue entry whose text is in the composer. */
  editingQueuedRunId?: string | null
  onCancelQueuedRunEdit?: () => void
  /** The live run's own answer about steering, when it cannot steer at all. */
  steerBlockedReason?: string | null
  /** C4: the restart offer for this session and the press that continues it once. */
  restartContinue?: import('../../hooks/useHostQueue').RestartContinueState
  sessionEvidenceGap?: { status: 'unavailable' | 'empty' | 'error'; detail: string; title?: string; retry?: () => void; retrying?: boolean } | null
  emptyState?: { title: string; detail: string; status?: 'new-side-chat' | 'pending-first-send' | 'project-main' } | null
  busy: boolean
  queueWhileBusy?: boolean
  draftAttachments: DraftAttachment[]
  /**
   * The desktop-remote client keeps its own outbox queue, which this surface only displays: its
   * entries are intents for another machine, so the host queue of this window is not its truth.
   */
  queuedPrompts?: readonly RemoteQueuedPrompt[]
  /** The desktop-remote entry being edited; the host queue uses `editingQueuedRunId` instead. */
  editingQueuedId?: string | null
  movedQueuedId?: string | null
  onEditQueuedPrompt?: (messageId: string) => void
  onSaveQueuedPromptEdit?: (messageId: string, text: string) => void
  onCancelQueuedPromptEdit?: () => void
  slashOpen: boolean
  slashLoading: boolean
  slashCmds: SlashCmd[]
  slashReason?: string | null
  slashSel: number
  pendingQuestions?: AgentQuestionRequest[]
  stopStates?: Readonly<Record<string, AgentStopState>>
  stopRequest?: StopRequest
  historyWindow?: SessionHistoryWindow | null
  historyOlderLoading?: boolean
  onLoadOlderTurns?: () => void
  /** Scroll autoload for surfaces whose transcript accumulates pages without a history window. */
  historyAutoload?: { hasOlder: boolean; loading: boolean; onLoadOlder?: () => void }
  traceHealth?: TraceLiveHealth
  focusedTurnRunId?: string | null
  scrollNavigation?: { active: RefObject<boolean>; cancel: () => void }
  onTurnRef?: (runId: string, el: HTMLDivElement | null) => void
  onSelect: (event: TraceEvent) => void
  onOpenDiff?: (turn: Turn, turnDiff: TurnDiffSnapshot, initialPath?: string) => void
  onForkTurn?: (turn: Turn) => Promise<void>
  forkableRunIds?: ReadonlySet<string>
  /** G6: whether the host can serve a rewind at all; each turn still decides from its own boundary. */
  /** G6: the Provider answer before the entry is offered, per turn: a native revert or nothing. */
  rewindRunIds?: ReadonlySet<string>
  rewindAvailable?: boolean
  /** G6: a rewind is refused while a run is live, so the entry says why instead of disappearing. */
  rewindBusy?: boolean
  onOpenFile?: (target: WorkspaceFileTarget) => void
  onAnswerQuestion?: (response: AgentQuestionResponse) => Promise<void>
  onInput: (value: string) => void
  onChooseFolder: () => void
  onUnbindProject?: () => void
  onPickRecent: (cwd: string) => void
  onRemoveRecent: (cwd: string) => void
  onRetrySlash: () => void
  onPickSlash: (cmd: SlashCmd) => void
  onSlashSel: (index: number | ((index: number) => number)) => void
  onHideSlash: () => void
  onSend: () => void
  onStop: () => void
  onPasteImages: (files: File[]) => void
  onPasteClipboardImage: () => void
  onRemoveDraftAttachment: (id: string) => void
  onRemoveQueuedPrompt?: (messageId: string) => void
  onSelectAgent: (agentId: string) => void
  onOpenRunControls?: (menu: RunControlMenu) => void
  onAddPiAgent?: () => void
  onRemovePiAgent?: (id: string) => void
  onRunModel: (model: AgentModelRef | undefined) => void
  onRunEffort: (effort: string | undefined) => void
  onPermissionMode: (mode: AgentPermissionMode) => void
  onRescan?: () => void
  agentsScanning?: boolean
  agentsScanFailed?: boolean
  unavailableAgentIds?: ReadonlySet<string>
  agentScopeLabel?: string
  workspaceContext?: ReactNode
  workspaceSendLabel?: string
  workspaceSetup?: WorkspaceSetupState | null
  renderLocationPicker?: (menu: { open: boolean; onOpenChange: (open: boolean) => void }) => ReactNode
  remoteHost?: string
  composerNotice?: { text: string; tone: 'blocked' | 'error' | 'info'; action?: { label: string; onClick: () => void; disabled?: boolean } } | null
  attentionItems?: readonly ComposerAttentionItem[]
}

export type RunControlMenu = 'agent' | 'modelEffort' | 'permission'

export type SessionChatViewProps = Omit<ChatViewProps, 'input'> & {
  draftStore: ComposerDraftStore
  draftKey: string
}
