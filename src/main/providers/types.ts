import type {
  CapabilityEnvelope,
  McpAuthResult,
  McpSnapshot,
  McpTestResult,
  ProviderCommand,
  ProviderContext,
  ProviderDescriptor,
  ProviderId,
  SkillMeta
} from '../../shared/provider'
import type {
  AgentForceKillScope,
  AgentForkLastTurn,
  AgentForkSessionRequest,
  AgentInputAttachment,
  AgentModelRef,
  AgentPermissionMode,
  AgentQuestionRequest,
  AgentQuestionResponse,
  AgentRunControlCatalog,
  AgentSteerInput,
  AgentSteerResult,
  RuntimeProvider
} from '../../shared/runtime'
import type { TraceEvent } from '../../shared/trace'
import type { ParsedTurn } from '../normalize'
import type { BackgroundTaskInspectResult, BackgroundTaskStopResult, BackgroundWork } from '../../shared/background-work'
import type { CodexHookInspection, CodexHookTrustGrant } from '../codex-hook-trust'
import type { OpenCodeProjectPluginAuthorization } from '../opencode-plugin-trust'

/** Main-owned history body. This is not a renderer-supplied prompt override. */
export interface ProviderHistoricalContext {
  text: string
  contentHash: string
  /** Omission is only usable with an actual run-scoped retrieval tool. */
  requiresReader?: true
}

/**
 * Input acceptance is independent of execution success and conversation coverage.
 * textHash covers outgoing text only, not images, Skill metadata, or run controls.
 * contextHash=null means no imported history, not an empty-history hash.
 */
export type ProviderInputReceipt = { contextHash: string | null } & (
  | { status: 'not_sent'; reason: string }
  | { status: 'unknown'; textHash: string; reason: string }
  | {
      status: 'accepted'
      textHash: string
      nativeSessionId: string
      providerTurnId?: string
      source:
        | 'claude_sdk_success_result'
        | 'codex_turn_start_response'
        | 'pi_persisted_session_entry'
        | 'qoder_transcript_user_uuid'
        | 'opencode_prompt_user_message'
        | 'antigravity_prompt_response'
    }
)

export interface ProviderRunResult {
  externalSessionId?: string
  providerTurnId?: string
  forkTurnId?: string
  stopped?: boolean
  status?: 'completed' | 'failed' | 'cancelled' | 'interrupted'
  recordingFailure?: { message: string }
  mcp?: McpSnapshot
}

export interface ProviderRunHandle {
  promise: Promise<ProviderRunResult>
  interrupt: () => void
  forceKill: () => void
  stopBackgroundTask?: (taskId: string, options?: { attemptId?: string; childId?: string }) => Promise<BackgroundTaskStopResult>
  /** Bounded, caller-only detail; absent when the provider has no read-only capability. */
  inspectBackgroundTask?: (taskId: string, options?: { attemptId?: string; childId?: string; lines?: number }) => Promise<BackgroundTaskInspectResult>
  /** Present only for native non-interrupting, active-run message admission. */
  steer?: (input: AgentSteerInput) => Promise<AgentSteerResult>
  /**
   * forceKill 实际会杀掉什么。必填：只有 adapter 能证明硬杀仅限于本 run 时
   * 才能写 run_scoped；复用 client/server 的 transport 必须写 shared_transport，
   * 自动停止升级会据此拒绝发出会波及其他 run 的硬杀。
   */
  forceKillScope: AgentForceKillScope
  /**
   * A5：共享 transport 当下的活动计数是否为 1（forceKill 只会回收本 run 的 client/server）。
   * 只有 adapter 能读到真实计数时才提供；返回 false 时自动升级仍然拒绝硬杀。
   */
  exclusiveKillAvailable?: () => boolean
  getExternalSessionId: () => string | undefined
  getProviderTurnId?: () => string | undefined
  getForkTurnId?: () => string | undefined
  /**
   * Live snapshot, not permission to settle a conversation before run/archive convergence.
   * Remains readable after rejection; a rejected promise does not prove not_sent.
   */
  getInputReceipt?: () => ProviderInputReceipt | undefined
  getRecordingFailure?: () => { message: string } | undefined
}

export interface AuthorizedMcpExecution {
  cwd: string
  fingerprint: string
  targets: Array<{
    targetId: string
    name: string
    enabled: boolean
    config: Record<string, unknown>
  }>
  env: NodeJS.ProcessEnv
}

export interface McpAuthLoopback {
  redirectUri: string
  waitForCallback(): Promise<string>
  close(): void
}

export interface McpAuthInteraction {
  openExternal(url: string): Promise<void>
  prepareLoopbackCallback(): Promise<McpAuthLoopback>
}

/** Host-only context, kept apart from the user's prompt and native command syntax. */
export interface ProviderInputNote {
  text: string
  consume?: () => void
}

export interface ProviderRunRequest {
  runId: string
  /** Original input for native command / Skill dispatch, without historical context. */
  prompt: string
  historicalContext?: ProviderHistoricalContext
  restartNote?: ProviderInputNote
  /** Main-owned, run-scoped retrieval authority; never accepted from renderer input. */
  historyReader?: import('../conversation-history-reader').HistoryReaderConnection
  /** Session-scoped base-server tools; absent when the endpoint is unavailable. */
  orchestration?: import('./orchestration-injection').OrchestrationInjection
  historyBudget?: Pick<import('../conversation-handoff-budget').HandoffBudgetInput, 'contextUsage' | 'modelContextWindow'>
  /** Main opt-in for native receipts on first / history-free inputs as well. */
  trackInputReceipt?: true
  cwd?: string
  agentProfileId?: string
  resume?: string
  attachments: AgentInputAttachment[]
  model?: AgentModelRef
  effort?: string
  permissionMode?: AgentPermissionMode
  bypassHookTrust?: boolean
  codexHookTrust?: CodexHookTrustGrant[]
  openCodePluginTrust?: OpenCodeProjectPluginAuthorization
  /** Frozen by preview and revalidated at the adapter's actual transport boundary. */
  expectedContinuationKey?: string
  /** Frozen plain-text input contract; reject native rewrites before dispatch. */
  expectedInputTextHash?: string
  mcpExecution?: AuthorizedMcpExecution
  emit: (event: TraceEvent) => void
  /**
   * 把 Provider 原样发来的消息写进双流事件日志。只有真正拥有原生事件流的 adapter 才会
   * 调用它；没有调用就表示该 Provider 这一轮没有可观测的原生流，而不是流是空的。
   */
  recordNative?: (type: string, payload: unknown) => void
  onExternalSessionId?: (sessionId: string) => void
  requestUserInput?: (request: AgentQuestionRequest, signal: AbortSignal) => Promise<AgentQuestionResponse>
  /**
   * C3: the answer's run ended while Provider-native background work continued. The host submits an
   * `origin: 'agent'` wake through D1's queue, so the session reports that work as an agent turn.
   */
  onBackgroundWake?: (wake: {
    taskIds: string[]
    reason: 'continuation' | 'terminal' | 'cleared'
    sessionId: string
    cwd: string | undefined
  }) => void
  /** A2：本会话已接受的规则持久副本，重开 Provider 进程时重新带上。 */
  sessionPermissionRules?: SessionPermissionRuleAccess
}

export interface SessionPermissionRuleAccess {
  rules(sessionId: string | undefined): Array<{ toolName: string; ruleContent: string }>
  record(sessionId: string, rules: readonly { toolName: string; ruleContent: string }[]): void
}

interface NativeForkGuard {
  /** Main-owned identity fence: before Provider effects, and again before fork if startup awaited RPC. */
  beforeFork?: () => Promise<void>
}

export interface ProviderForkLastTurnRequest extends AgentForkLastTurn, NativeForkGuard {
  sourceSessionId: string
  originalPrompt: string
  cwd?: string
  agentProfileId?: string
  model?: AgentModelRef
  permissionMode?: AgentPermissionMode
  codexHookTrust?: CodexHookTrustGrant[]
  openCodePluginTrust?: OpenCodeProjectPluginAuthorization
  mcpExecution?: AuthorizedMcpExecution
}

export interface ForkLastTurnFacet {
  fork(request: ProviderForkLastTurnRequest): Promise<{ externalSessionId?: string }>
}

export interface ProviderForkSessionRequest extends AgentForkSessionRequest, NativeForkGuard {
  expectedContinuationKey?: string
  codexHookTrust?: CodexHookTrustGrant[]
  openCodePluginTrust?: OpenCodeProjectPluginAuthorization
  mcpExecution?: AuthorizedMcpExecution
}

export interface ForkSessionFacet {
  fork(request: ProviderForkSessionRequest): Promise<{ externalSessionId?: string }>
}

/**
 * G6: what this Provider can do about turns the user throws away. Declaring the facet is the whole
 * capability: a Provider without it never shows 倒回对话, and the host refuses the op by name instead
 * of discarding turns the Provider still remembers.
 */
export interface RewindThreadFacet {
  /**
   * Remove every turn after `keptNativeTurnId` from the Provider's own conversation, or the last
   * `discardedTurns` when the kept turn has no native id (the whole conversation is discarded).
   * Idempotent: calling it again after it already applied reverts nothing further.
   */
  rewind(request: ProviderRewindThreadRequest): Promise<ProviderRewindThreadResult>
}

export interface ProviderRewindThreadRequest {
  externalSessionId: string
  cwd: string
  /** Absent means the request only moves the conversation; no run or file access is requested. */
  permissionMode?: AgentPermissionMode
  /** Native id of the turn that stays. Absent means nothing is kept. */
  keptNativeTurnId?: string
  /** Terminal turns after the boundary; the fallback when no native id is known. */
  discardedTurns: number
  codexHookTrust?: CodexHookTrustGrant[]
  mcpExecution?: AuthorizedMcpExecution
}

export type ProviderRewindThreadResult =
  | { status: 'rewound' }
  /** The Provider cannot rewind this conversation; the host keeps the discard unchanged. */
  | { status: 'unsupported'; reason: string }

export interface SkillsFacet {
  list(context: ProviderContext): Promise<CapabilityEnvelope<SkillMeta[]>>
}

export interface McpFacet {
  snapshot(
    context: ProviderContext,
    refresh?: boolean,
    execution?: AuthorizedMcpExecution,
    /** Honoured only where MCP_LIVE_CHECK_CANCEL says the check is cancellable. */
    signal?: AbortSignal
  ): Promise<CapabilityEnvelope<McpSnapshot>>
  test?(
    context: ProviderContext,
    name: string,
    execution?: AuthorizedMcpExecution
  ): Promise<CapabilityEnvelope<McpTestResult>>
  reauthenticate?(
    context: ProviderContext,
    targetId: string,
    execution: AuthorizedMcpExecution | undefined,
    interaction: McpAuthInteraction
  ): Promise<CapabilityEnvelope<McpAuthResult>>
}

export interface CommandsFacet {
  list(context: ProviderContext): Promise<CapabilityEnvelope<ProviderCommand[]>>
}

export interface HookTrustFacet {
  inspect(context: ProviderContext): Promise<CodexHookInspection>
}

export interface RunControlsFacet {
  read(context: ProviderContext): Promise<CapabilityEnvelope<AgentRunControlCatalog>>
}

export interface SessionEvidenceFacet {
  enrich(context: ProviderContext, turns: ParsedTurn[]): Promise<ParsedTurn[]>
}

/** A kept Pi process can be inspected/controlled after its launching run returned. */
export interface BackgroundSessionFacet {
  read(context: ProviderContext): Promise<BackgroundWork | undefined>
  /** All live background work still owned by kept sessions. */
  active?(): Promise<Array<{ context: ProviderContext; work: BackgroundWork }>>
  stop(context: ProviderContext, task: { taskId: string; attemptId?: string; childId?: string }): Promise<BackgroundTaskStopResult>
  inspect(context: ProviderContext, task: { taskId: string; attemptId?: string; childId?: string; lines?: number }): Promise<BackgroundTaskInspectResult>
}

export interface ProviderSessionCapabilities {
  /** Input can be injected into a running turn without interrupting it. */
  nativeSteer: boolean
  /**
   * G4: a released session can still be continued by its native id. False means releasing the
   * process throws the conversation away, so the session is kept for the long idle window instead.
   */
  nativeResume: boolean
  /**
   * C4: a resume failure from the real CLI is recognizable, so the host can emit the fixed code
   * `provider_resume_unavailable` and open a fresh session. False means the CLI reports the loss
   * without anything Scry can attribute, so automatic fallback cannot trigger for that Provider.
   */
  resumeFailureVerified: boolean
  /**
   * A2: an accepted "本次会话允许" rule survives the Provider process. True only where the Provider
   * takes a settings allow list Scry can send again on the next launch; a Provider that keeps the rule
   * in its own memory alone loses it when the process is recreated, so the App must not offer it.
   */
  sessionPermissionRules: boolean
  /** G5: whether the Provider has background work Scry tracks. A Provider without it says `none`. */
  backgroundWork: 'native' | 'none'
  /** C3(b): whether finished background work wakes the run that started it. */
  backgroundWake: boolean
}

export interface ProviderAdapter {
  readonly id: ProviderId
  readonly runtimeProvider: RuntimeProvider
  /**
   * Stable identity of the actual transport/auth home used by run(). The key is
   * opaque and may be conservative (a credential refresh can require fresh
   * confirmation); it must never be inferred from a display label or model.
   */
  continuationKey?(context: ProviderContext): Promise<string> | string
  describe(): Promise<ProviderDescriptor>
  run(request: ProviderRunRequest): ProviderRunHandle
  /** Opt in after history wire input and native receipts (including ordinary input) are implemented. */
  readonly historicalContext?: true
  /**
   * The adapter keeps a pooled process that later catalog reads reuse (see
   * `provider-warm-pool.ts`). Only such an adapter benefits from a warm read on
   * session open: for a cold-only provider that read is one extra start with no
   * later reuse, so the host does not prewarm it.
   */
  readonly catalogWarmPool?: true
  /** Adapter checks the actual reader is active before submitting model input. */
  readonly historyReader?: true
  readonly forkLastTurn?: ForkLastTurnFacet
  readonly forkSession?: ForkSessionFacet
  /** G6: 倒回对话 removes the discarded turns from the Provider's own conversation. */
  readonly rewindThread?: RewindThreadFacet
  readonly skills?: SkillsFacet
  readonly mcp?: McpFacet
  readonly commands?: CommandsFacet
  readonly hookTrust?: HookTrustFacet
  readonly runControls?: RunControlsFacet
  /**
   * C1/C2: what this Provider can do *inside* one live session. A Provider that cannot steer
   * mid-turn must be interrupted and restarted for a follow-up, so the dispatcher reads this
   * declaration instead of assuming every Provider behaves like Claude.
   */
  readonly sessionCapabilities?: ProviderSessionCapabilities
  readonly sessionEvidence?: SessionEvidenceFacet
  readonly backgroundSession?: BackgroundSessionFacet
  /** Keep receiving native turns after the foreground run returned. */
  readonly nativeTurns?: { setHost(host: import('./pi-native-turn').PiNativeTurnHost | undefined): void }
  invalidateContext?(context: ProviderContext): Promise<void> | void
  dispose?(): Promise<void> | void
}
