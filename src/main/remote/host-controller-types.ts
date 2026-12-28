import type { DesktopDirectoryPage, DesktopDirectoryQuery, DesktopHostRead, DesktopHostReadResult, DesktopRemoteContext, DesktopRemoteProjectAction, DesktopRemoteSessionAction, DesktopRemoteForkSessionRequest, DesktopRemoteDeleteSessionRequest, RemoteProviderQuery } from '../../shared/desktop-remote'
import type { DeleteSessionResult, McpSnapshot } from '../../shared/provider'
import type { LlmPerformanceHistory, LlmPerformanceSummary } from '../../shared/llm-performance'
import type { UsageAnalytics, UsageAnalyticsRangeDays } from '../../shared/trace'
import type { AgentForkLastTurn, AgentRestartLastTurn } from '../../shared/runtime-types'
import type { ProjectChatTarget } from '../../shared/project-chat'
import type { WorkspaceStartSelection } from '../../shared/workspace-selection'
import { type PairingDependencies } from './pairing'
import { type LedgerEvent, type LedgerStore } from './session-ledger'
import { type RemoteProjectRef, type RemoteDirectoryListing, type RemoteProviderRef, type RemoteCommandCatalog, type RemoteCommandQuery, type RemoteSessionRef, type RemoteHistoryTurn, type RemoteHistoryQuery, type RemoteHistoryPreview, type RemoteHistoryVersion, type RemoteHistoryTurnsPage, type RemoteHistoryTurnsPageQuery } from './remote-gateway'
import { type RunOutputStore } from './run-output-log'
import { type WorkspaceAuthorizer, type RemoteRunTarget } from './remote-run-policy'
import { type RemoteSessionStatus, type RemoteSessionStatusQuery } from './remote-workspace'
import { ProviderOperationGate } from '../provider-operation-gate'
import { type AgentPermissionMode, type AgentQuestionRequest, type AgentQuestionResponse } from '../../shared/runtime'
import { DesktopAttachmentStore } from './desktop-attachments'
import type { OrchestrationAuthorityHooks } from './orchestration-seam'
import type { HostAdminNotice } from '../../shared/host-admin'
import type { RemoteExecutionOutcome } from './remote-dispatcher'

// The structured routing a device intent must resolve to before any Provider
// run. Carried in the intent detail as JSON; malformed detail is denied.
export interface RemoteIntentAttachment {
  kind: 'image' | 'text'
  name: string
  mimeType: string
  dataBase64: string
  size: number
  attachmentId?: string
  sha256?: string
  index?: number
  totalCount?: number
  intentId?: string
}

export interface RemoteIntentRouting extends RemoteRunTarget {
  projectChat?: ProjectChatTarget
  prompt?: string
  modelId?: string
  modelProviderId?: string
  effort?: string
  permissionMode?: AgentPermissionMode
  /** Scheme C: explicit runtime transport (e.g. Rotom on pi_rpc); absent keeps the Provider default. */
  runtimeProvider?: string
  // A fresh session in a managed worktree (device submits only; see parseRouting).
  workspace?: WorkspaceStartSelection
  // Inline payloads are retained for older peers; current desktop peers send
  // persistent, hash-bound host attachment references. Images are forwarded as
  // native Provider attachments; UTF-8 text/code files become explicit context
  // blocks. The parser and attachment store validate every byte before the
  // Provider can see it.
  attachments?: RemoteIntentAttachment[]
  // The Provider's own session id to CONTINUE (resume) instead of starting a
  // fresh conversation. Present when the device sends a follow-up into an opened
  // session; absent for a brand-new session. Authorization is unchanged (still by
  // cwd + provider); resume only selects which conversation the run continues.
  resume?: string
  // Host-injected owner identity for persisted attachment references.
  attachmentPeer?: string
  // Edit-last-message boundaries, App submits only: validated by the App's own
  // normalizer, so the daemon never decides on its own whether a boundary is trusted.
  forkLastTurn?: AgentForkLastTurn
  restartLastTurn?: AgentRestartLastTurn
  expectedExternalSessionId?: string
  // App submits only: a conversation run whose launch the daemon holds in memory
  // (managed-launches.ts). The run id is the conversation turn's own.
  conversation?: { conversationId: string; runId: string; ordinal?: number }
}

// A run the owner started in the Mac UI (RunRegistry), as the host proves it
// right now. Only not-yet-done runs are listed; absence is "not observed", never
// "completed".
export interface MacRunView {
  runId: string
  providerId: string
  agentProfileId?: string
  cwd: string
  externalSessionId?: string
  prompt: string
  questions: AgentQuestionRequest[]
  stopping: boolean
}

export interface MacRunSource {
  list(): MacRunView[]
  // Same bounded stop lifecycle as the Mac stop button; true = requested.
  stop(runId: string): boolean
  // Same broker as the Mac question dialog; false = no such pending question.
  answer(response: AgentQuestionResponse): boolean
}

export interface ToolPanelSources {
  analytics(rangeDays: UsageAnalyticsRangeDays): Promise<UsageAnalytics> | UsageAnalytics
  llmPerformance(): Promise<[LlmPerformanceHistory, LlmPerformanceSummary]> | [LlmPerformanceHistory, LlmPerformanceSummary]
  // Read-only: the host runs its own static scan in the Mac's current workspace
  // and reports why it could not when that is impossible. The device supplies
  // only a provider id, never a path.
  mcpTrust(query: { providerId: string }): Promise<{
    snapshot: McpSnapshot | null
    scan?: unknown
    unavailable?: string
  }>
}

export interface HostControllerDependencies {
  readDesktop?(query: DesktopHostRead, scope?: 'local' | 'remote'): Promise<DesktopHostReadResult>
  desktopWorkbench?: import('./desktop-workbench').DesktopWorkbenchHost
  desktopDirectories?: {
    list(query: Extract<DesktopDirectoryQuery, { action: 'list' }>): DesktopDirectoryPage
    select(path: string): RemoteProjectRef
  }
  pairing: PairingDependencies
  // Durable ledger backing store (JSONL file store in production).
  ledgerStore: LedgerStore
  // Production supplies a durable cursor store; omission keeps the explicit bounded fallback.
  outputStore?: RunOutputStore
  // Resolves and authorizes a workspace against the known-project authority.
  workspace: WorkspaceAuthorizer
  readSessionStatus?(query: RemoteSessionStatusQuery): RemoteSessionStatus
  // Mac UI runs the device may see and control. Absent => only remote runs.
  macRuns?: MacRunSource
  // `output` streams the assistant's real trace CONTENT (masked, bounded) to the
  // device; distinct from the opaque lifecycle `progress` markers.
  runProvider(input: {
    runId: string
    routing: RemoteIntentRouting
    verifyProjectChat?: (owner: string) => Promise<void>
    progress(detail?: string): void
    output(chunk: { kind: 'output' | 'reasoning' | 'tool' | 'tool_result'; text: string }): void
    /** The Provider start or subscription has been accepted and can own the durable start effect. */
    accepted(): void
    // The run's trace changed with neither output nor a ledger marker: a notice for the
    // App event feed (onRunActivity), never content.
    activity?(): void
    requestUserInput(request: AgentQuestionRequest, signal: AbortSignal): Promise<AgentQuestionResponse>
    // Aborted only when the paired device explicitly asks to stop this run. The
    // binding forwards it to the Provider's own interrupt; the ledger lifecycle
    // still settles from the real Provider result, never from the request.
    stopSignal: AbortSignal
    // Scope of the grant that submitted this run. Policy that differs by scope reads
    // this, never the transport: transport says where bytes came from, not who the
    // caller is.
    grantScope?: 'local' | 'remote'
  }): Promise<RemoteExecutionOutcome>
  // The ledger refused a run before it reached the run start (policy, routing or
  // attachments). A daemon conversation send waits on that start, so it learns the
  // refusal here instead of waiting forever.
  onDispatchRefused?(input: { detail?: string; grantScope: 'local' | 'remote'; error: unknown }): void
  // A run's ledger events or output changed (P3f E2): the App's event feed names the
  // run so only that run re-reads. Observation only; it never fails the run.
  // `intentSeq` is where the run's ledger evidence starts (E3).
  onRunActivity?(runId: string, intentSeq?: number): void
  // Optional shadow observer invoked after each durable H1 ledger append (P4-1 fail-open).
  onLedgerEvent?(
    event: LedgerEvent,
    meta?: { peerCertSHA256?: string; grantScope?: 'local' | 'remote'; answeredByPeer?: string }
  ): void
  // Optional P4-2 authoritative orchestration seam.
  orchestration?: OrchestrationAuthorityHooks
  // Snapshot of host-authorized project directories a device may target. Absent
  // => the device sees an honest empty list (never a fabricated one).
  listProjects?(): RemoteProjectRef[]
  listRemovedProjects?(): string[]
  // Immediate child folders under an authorized project path. The source must
  // canonicalize and reject paths outside the original host grant.
  listDirectories?(path?: string): RemoteDirectoryListing
  // Metadata snapshot; it must not probe Provider controls.
  listProviders?(): RemoteProviderRef[]
  // Explicit legacy all-controls request.
  listProvidersFull?(): Promise<RemoteProviderRef[]>
  // Controls for one already-selected, authorized context.
  listProviderControls?(query: Extract<RemoteProviderQuery, { detail: 'selected' }>): Promise<RemoteProviderRef>
  // Provider-native slash commands for one authorized workspace context.
  listCommands?(query: RemoteCommandQuery): Promise<RemoteCommandCatalog>
  // Host-owned session metadata writes. The callback must use the host store.
  /** `actor` names the caller that asked for the change, so the recorded event keeps it. */
  projectAction?(cwd: string, action: DesktopRemoteProjectAction, authorize: () => void, actor?: string): Promise<boolean> | boolean
  sessionAction?(context: DesktopRemoteContext, action: DesktopRemoteSessionAction, authorize: () => void, actor?: string): Promise<boolean> | boolean
  sessionFork?(request: DesktopRemoteForkSessionRequest, authorize: () => void): Promise<{ externalSessionId: string }>
  sessionDelete?(
    request: DesktopRemoteDeleteSessionRequest,
    authorize: () => void,
    grantScope?: 'local' | 'remote',
    /** D4: recorded on the tombstone event, so the delete names the device that asked. */
    actor?: string
  ): Promise<DeleteSessionResult>
  // Optional sources for the paired device's read-only tool panels. The host
  // shapes the returned data; an absent source makes its panel unavailable.
  toolPanels?: ToolPanelSources
  // Snapshot of the host session catalog a device may browse. Absent => empty.
  listSessions?(): RemoteSessionRef[]
  sessionCatalogRevision?(): string
  // Read one session's real conversation content. Absent => empty transcript.
  readHistory?(query: RemoteHistoryQuery): Promise<RemoteHistoryTurn[]>
  // Small recent evidence only; unlike full history, unavailable is explicit.
  readHistoryPreview?(query: RemoteHistoryQuery): Promise<RemoteHistoryPreview>
  // Metadata-only source stamp used by refresh; it must not materialize history.
  readHistoryVersion?(query: RemoteHistoryQuery): Promise<RemoteHistoryVersion>
  readHistoryTurnsPage?(query: RemoteHistoryTurnsPageQuery): Promise<RemoteHistoryTurnsPage>
  /**
   * G6: executes one queued 倒回对话 — the Provider reverts its own conversation, then the discard is
   * recorded. Absent means this host cannot rewind natively and the effect fails by name.
   */
  rewindThread?(runId: string): Promise<'done' | 'retry' | 'failed'>
  // Optional shared operation gate (auth vs run mutual exclusion). A fresh one
  // is created when omitted; production passes the app-wide gate.
  gate?: ProviderOperationGate
  attachmentStore?: DesktopAttachmentStore
  attachmentDirectory?: string
  /**
   * P8 §5: this machine's资源汇总 for a remote reader. The answer MUST already be the
   * remote scope (the daemon samples with redaction); this layer never adds local detail.
   */
  readHostMetrics?(): Promise<import('../../shared/host-metrics').HostMetricsSnapshot>
  // P5-7: recent sanitized host CLI admin notices (present only when SCRY_EXPERIMENTAL_HOST_CLI=1).
  listHostAdminNotices?(): HostAdminNotice[]
}
