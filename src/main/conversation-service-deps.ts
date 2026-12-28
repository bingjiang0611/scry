import type { ConversationArchiveRef, ConversationBinding, Conversation, ConversationItemRef, ConversationTarget } from '../shared/conversation'
import type { HistoryReaderConnection, HistoryReaderItem, LiveHistory } from './conversation-history-reader'
import type { PreparedAttachment } from './attachment-store'
import type { ProviderHistoricalContext, ProviderInputReceipt } from './providers/types'
import type { AgentStartRequest } from '../shared/runtime'
import type { LoadedSessionTurn } from './session-history'
import type { ProviderId } from '../shared/provider'
import type { TraceEvent } from '../shared/trace'
import type { StreamedTurn } from './conversation-side-chat-stream'
import type { ConversationStore } from './conversation-store'
import type { LegacyRotomResolution } from './legacy-rotom-binding'

/** Catalog-verified composite identity of a read-only native side-chat source. */
export interface SideChatNativeSource {
  providerId: ProviderId
  agentProfileId?: string
  /** Canonicalized project directory; never a renderer-supplied path. */
  cwd: string
  nativeSessionId: string
}

/** One Provider-native turn read by an existing bounded reader; never executed. */
export interface SideChatNativeTurn {
  runId: string
  providerTurnId?: string
  /**
   * Terminal marker the Provider wrote on this turn's last assistant message
   * (Claude `stop_reason`, Pi `stopReason`). Absent when the reader proves none,
   * so visible text alone is never treated as a finished turn.
   */
  stopReason?: string
  userText: string
  items: TraceEvent[]
}

/**
 * Read-only native source seam at the main service boundary. Implementations must
 * resolve identity from the App catalog and must not start a Provider, mutate
 * ownership or write a trace archive. `null` means this build has no verified
 * native reader for that Provider.
 */
export interface SideChatSourceDeps {
  /** Required: a native source without a verified catalog identity is not evidence. */
  assertNativeSource: (source: SideChatNativeSource) => Promise<void>
  /**
   * Optional: a Provider whose transcript can be projected record by record. Bodies stay
   * spooled, so a single huge tool result never becomes a value in memory.
   */
  streamNativeTurns?: (source: SideChatNativeSource) => Promise<AsyncGenerator<StreamedTurn> | null>
  readNativeTurns?: (source: SideChatNativeSource) => Promise<SideChatNativeTurn[] | null>
}

export type SideChatServiceDeps = Pick<ConversationServiceDeps,
  'store' | 'supportsHistoricalInput' | 'supportsHistoryReader' | 'sideChatSource'>

export interface ConversationTerminal {
  status: 'completed' | 'failed' | 'cancelled' | 'interrupted'
  receipt?: ProviderInputReceipt
  /**
   * The failure the run reported. It is not a receipt: a Provider that throws before it can claim
   * or refuse the input leaves no acceptance evidence, and the settlement records this text as the
   * reason the turn was not sent.
   */
  failureReason?: string
  finalItems: ConversationItemRef[]
  archive?: ConversationArchiveRef
}

export interface ManagedConversationStart {
  conversationId: string
  delegationNotice?: true
  /** Authoritative turn ordinal allocated by ConversationStore (carried to ledger routing & shadow). */
  ordinal?: number
  /** Attention owner when it is not this conversation (a side chat's source row). */
  attentionKey?: string
  runId: string
  target: ConversationTarget
  resumeSessionId: string | null
  /** Verified legacy Pi profile this turn migrates to Rotom; absent for ordinary runs. */
  legacyRotomFrom?: string
  /**
   * C4: this turn continues a conversation whose native session could not be resumed. The run
   * records the fallback with what the new session was given, so the App can say so.
   */
  resumeFallback?: { fromNativeSessionId: string; handedItems: number; coveredThroughOrdinal: number }
  historicalContext?: ProviderHistoricalContext
  historyReader?: HistoryReaderConnection
  liveHistory?: LiveHistory
  historyItems?: HistoryReaderItem[]
  historySnapshotId?: string
  historyBudget?: import('./providers/types').ProviderRunRequest['historyBudget']
  /** Main calls this after materializing native attachments, before dispatch. */
  prepareInput: (attachments: PreparedAttachment[], restartNote?: string) => { prompt: string; inputTextHash: string }
  /** Only the host can prove this ledger run has the session tools, after attachment preparation. */
  projectInput?: (ledgerRunId: string) => { text: string; inputTextHash: string } | undefined
  /** Hash of the supported text/image/native settings scope frozen before launch. */
  requestHash: string
  inputTextHash: string
  /** Exact request fingerprint persisted in the durable command intent. */
  payloadHash: string
  onProviderDispatchAttempt?: () => void
  onTerminal: (terminal: ConversationTerminal) => Promise<void>
}

export interface ConversationServiceDeps {
  store: ConversationStore
  readProjection?: ReadConversationProjection
  projectCoordinator?: (rootId: string, cwd: string, ledgerRunId: string, prompt: string) => string | undefined
  resolveContinuationKey: (context: { providerId: ProviderId; cwd: string; agentProfileId?: string }) => Promise<string>
  supportsHistoricalInput: (providerId: ProviderId) => boolean
  /**
   * F: how far a native session already received this conversation. Absent, or a reader that cannot
   * answer, means "no cursor": the handoff hands over the whole visible history, as it did before.
   */
  handoffCursor?: (input: {
    conversationId: string
    providerId: string
    agentProfileId?: string
    cwd: string
    nativeSessionId?: string
  }) => Promise<number | null>
  /**
   * Resolves a managed Pi/Rotom legacy binding for a Rotom request. Without it only normal
   * target resolution applies; legacy Pi/Rotom targets are never sent as plain Pi.
   */
  legacyRotomBinding?: (input: {
    conversation: Conversation
    providerId: ProviderId
    agentProfileId?: string
  }) => Promise<LegacyRotomResolution>
  supportsHistoryReader?: (providerId: ProviderId) => boolean
  startAppRun: (request: AgentStartRequest, options: { managedConversation: ManagedConversationStart }) => Promise<{ runId: string }>
  forkNative?: (request: { source: Conversation; binding: ConversationBinding; turn: Conversation['turns'][number]; permissionMode: AgentStartRequest['permissionMode']; beforeFork: () => Promise<void> }) => Promise<string>
  loadItemText?: (conversation: Conversation, ref: ConversationItemRef) => Promise<string>
  /**
   * Batch projection of archived turns for one visible page. A page can hold 40 turns of
   * the same native session, so the loader reads each session once instead of per turn.
   */
  loadTurns?: (conversation: Conversation, turns: readonly Conversation['turns'][number][]) => Promise<ReadonlyMap<string, LoadedSessionTurn>>
  sideChatSource?: SideChatSourceDeps
  /**
   * A send's turn left both the pending ledger and the active set. Called after both,
   * so a window that re-reads on it sees one settled state, never the stale page it read
   * mid-run. Observation only: a failing notice never changes the recorded outcome.
   */
  onTurnSettled?: (conversationId: string) => void
}

/** The daemon owns the current presentation. The ledger still owns content and bindings. */
export type ReadConversationProjection = (conversation: Conversation) => {
  revSeq: number
  legacy: boolean
  title: string | null
  pinnedAt: number | null
  archivedAt: number | null
  activeRunId: string | null
  turnOrdinals: (runIds: readonly string[]) => ReadonlyMap<string, number>
  delegationNoticeIds?: (turns: ReadonlyArray<Conversation['turns'][number]>) => ReadonlySet<string>
} | null | undefined
