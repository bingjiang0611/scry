import type { ProviderRunHandle, ProviderRunRequest } from '../providers/types'
import type { RemoteIntentRouting } from './host-controller'
import type { TraceEvent } from '../../shared/trace'
import type { AgentInputAttachment, AgentQuestionRequest, AgentQuestionResponse, AgentStartRequest } from '../../shared/runtime'
import type { WorkspacePrepareProgress } from '../../shared/workspace-selection'
import { traceEventToOutputChunk } from './trace-output'
import { startLegacyRemoteRun } from './remote-run-binding-legacy'
import { claimConversationLaunch, type ConversationRunMarker, type ManagedLaunch } from './managed-launches'
import type { RemoteExecutionOutcome } from './remote-dispatcher'
import { permissionEffectWithinCaller } from '../../shared/permission-policy'

// The remote binding adapts an authenticated device intent to the canonical
// App run lifecycle. Production supplies startAppRun from index.ts, so trust,
// attachments, hooks, managed recorder, RunRegistry observation, diff/archive,
// and final recording settlement are not duplicated here. The legacy provider
// seam below exists only for focused protocol tests.
//
// What this binding guarantees:
//
//   - Workspace authorization and provider/profile auth-operation gating are
//     enforced UPSTREAM (RemoteRunPolicy/GatedExecutor). Canonical admission
//     handles session conflicts; independent sessions may run concurrently.
//   - The canonical start callback is invoked exactly once with a freshly minted
//     scry runId. The ledgerRunId <-> scryRunId correlation is emitted as the
//     FIRST progress marker so the device can join the two ids.
//   - Native Provider clarification, editor, and permission prompts are routed
//     through the authenticated remote interaction broker. The binding never
//     synthesizes an approval or substitutes an empty answer.

export interface RemoteRunTrace {
  providerId: string
  cwd: string
  prompt: string
  scryRunId: string
  externalSessionId: string
  providerTurnId?: string
  forkTurnId?: string
  agentProfileId?: string
  attachments: AgentInputAttachment[]
  items: TraceEvent[]
}

export interface RemoteRunCompletion {
  status: 'completed' | 'failed' | 'cancelled' | 'interrupted'
  recording: 'committed' | 'failed'
  externalSessionId?: string
  providerTurnId?: string
  forkTurnId?: string
  error?: string
}

// `M` is the conversation launch payload the host passes through (ManagedConversationStart
// in the daemon): the conversation/run identity plus the native session the turn resumes,
// which scopes a verified legacy migration to that exact binding.
type ConversationLaunchMarker = ConversationRunMarker & { resumeSessionId?: string | null }
export interface RemoteRunBindingDependencies<M extends ConversationLaunchMarker = ConversationLaunchMarker> {
  startAppRun?(input: {
    runId: string
    ledgerRunId: string
    origin: 'remote'
    request: AgentStartRequest
    providerPrompt?: string
    stopSignal: AbortSignal
    requestUserInput(request: AgentQuestionRequest, signal: AbortSignal): Promise<AgentQuestionResponse>
    onTraceEvent(event: TraceEvent): void
    onSession?(externalSessionId: string): void
    onRegistered?(info: { cwd: string }): void
    onWorkspaceProgress?(progress: WorkspacePrepareProgress): void
    permissionModeOverride?: AgentStartRequest['permissionMode']
    // The verified submitter's scope, forwarded so the pipeline can take the App's
    // path for a local grant instead of inferring it from `origin`.
    grantScope?: 'local' | 'remote'
    // A conversation run (daemon `conversation:send`): the launch's own settlement
    // callbacks, and the moment the run is registered so the send can answer.
    managedConversation?: M
    onStarted?(runId: string): void
  }): Promise<RemoteRunCompletion>
  // Daemon mode: claims the launch a conversation intent names (managed-launches.ts).
  managedLaunch?(runId: string): ManagedLaunch<M> | undefined
  messageLaunch?(runId: string, routing: RemoteIntentRouting, verifyProjectChat?: RemoteRunInput['verifyProjectChat']): Promise<{
    permissionMode: NonNullable<AgentStartRequest['permissionMode']>
    launch?: ManagedLaunch<M>
    /** A final admission check may have withdrawn refs after the outbox claim. */
    wakePrompt?: string
  } | undefined>
  run?(providerId: string, request: ProviderRunRequest): ProviderRunHandle
  permissionModeOverride?: AgentStartRequest['permissionMode']
  // scry runId minting; overridable for deterministic tests.
  nextScryRunId?: () => string
  // Optional Mac-catalog side effects so a device-initiated run is VISIBLE in the
  // owner's Scry session history exactly like a local run (the user's expectation:
  // "see the conversation on the Mac"). The binding stays pure - it does not know
  // runtimeProvider or where the catalog lives; index.ts resolves that and writes
  // an AppSession. Absent (tests) => no catalog side effect, run behaviour
  // unchanged. These record REAL identities only (minted scryRunId, the
  // Provider's own externalSessionId); nothing is fabricated.
  onRunStarted?(info: { providerId: string; cwd: string; prompt: string; scryRunId: string; agentProfileId?: string }): void
  onRunSession?(info: { providerId: string; cwd: string; prompt: string; scryRunId: string; externalSessionId: string; agentProfileId?: string }): void
  // Persist the run as a REAL Scry trace archive so the owner can OPEN the
  // conversation transcript on the Mac (not just see it listed). The binding
  // hands over the REAL accumulated trace events + the Provider's own session id;
  // index.ts builds the same trace archive a local run would (managed recorder
  // OFF). Called once on a terminal run that produced a session id. Best-effort:
  // a failed archive write never fails the run. Nothing is fabricated - these are
  // the Provider's real streamed events.
  // Awaited before the observer settles and before the ledger settles, so a
  // reader that sees the run end can already read its archive.
  onRunArchive?(info: RemoteRunTrace & { status: 'completed' | 'failed' | 'cancelled' | 'interrupted'; error?: string }): void | Promise<void>
  // Coalesced running evidence for crash recovery, not a fabricated terminal.
  // At most one write in flight; final archiving waits for it before replacing it.
  onRunCheckpoint?(info: RemoteRunTrace): Promise<void>
  // Mac-side live observation of this run (index.ts registers it in the same
  // RunRegistry as local runs). Opened before the Provider starts so no event
  // is missed; settled exactly once after the archive write, on every path.
  observe?(info: { providerId: string; cwd: string; prompt: string; ledgerRunId: string; scryRunId: string; agentProfileId?: string; resume?: string; attachments: AgentInputAttachment[] }): RemoteRunObserver
}

export interface RemoteRunObserver {
  attach(handle: ProviderRunHandle): void
  event(ev: TraceEvent): void
  session(externalSessionId: string): void
  // A native question is pending on the remote broker (request.runId is the
  // scry runId), so the Mac can show it too. Closed exactly once per question,
  // whichever side answered or when the Provider withdrew it.
  question(request: AgentQuestionRequest): void
  questionClosed(questionId: string): void
  // The Provider reached a terminal result; the archive may still be writing.
  done(result: { status: 'completed' | 'failed' | 'cancelled' | 'interrupted'; errorText?: string }): void
  settled(): void
}

export interface RemoteRunInput {
  // The durable ledger runId (recorded/dispatched by the dispatcher). Kept in
  // the signature for clarity and for the correlation marker below.
  runId: string
  routing: RemoteIntentRouting
  verifyProjectChat?: (owner: string) => Promise<void>
  // Opaque, non-secret, non-terminal progress marker sink (ledger.markProgress).
  progress(detail?: string): void
  // The assistant's REAL trace CONTENT sink (masked + bounded by the log). This
  // is what lets the device render the actual output, not just the lifecycle.
  output(chunk: { kind: 'output' | 'reasoning' | 'tool' | 'tool_result'; text: string }): void
  accepted?(): void
  // The run's trace changed with no output and no ledger marker (a harness stage such
  // as a native turn still pending). A notice only, never content: without it the App,
  // which reads a run when told it changed, sees that item only on its fallback poll.
  activity?(): void
  requestUserInput?(request: AgentQuestionRequest, signal: AbortSignal): Promise<AgentQuestionResponse>
  // Device stop request. Forwarded to the Provider handle's own interrupt; the
  // run still settles from the Provider result (e.g. status `interrupted`).
  stopSignal?: AbortSignal
  // Scope of the grant that submitted this run. A local (App) submit keeps the
  // user's own permission mode; the owner's SCRY_REMOTE_PERMISSION_MODE override is
  // for devices and must not silently rewrite the Mac's own runs.
  grantScope?: 'local' | 'remote'
}

const marker = (value: Record<string, unknown>): string => JSON.stringify(value)

export function createRemoteRunBinding<M extends ConversationLaunchMarker = ConversationLaunchMarker>(deps: RemoteRunBindingDependencies<M>): (input: RemoteRunInput) => Promise<RemoteExecutionOutcome> {
  let seq = 0
  const nextScryRunId = deps.nextScryRunId ?? (() => `remote-run-${Date.now().toString(36)}-${(seq++).toString(36)}`)
  return async function startRemoteRun(input: RemoteRunInput): Promise<RemoteExecutionOutcome> {
    const { routing } = input
    if (routing.projectChat && (!deps.startAppRun || !deps.messageLaunch || !input.verifyProjectChat ||
        input.grantScope !== 'remote' || routing.conversation || routing.resume || routing.workspace ||
        (deps.permissionModeOverride && !permissionEffectWithinCaller(
          routing.providerId, deps.permissionModeOverride, routing.providerId, routing.permissionMode ?? 'default')))) {
      throw new Error('invalid_message_target')
    }
    if (deps.startAppRun) return startCanonicalRemoteRun(input)
    return startLegacyRemoteRun(deps, nextScryRunId(), input)
  }

  async function startCanonicalRemoteRun({ runId: ledgerRunId, routing, progress, output, accepted, activity, requestUserInput, stopSignal, grantScope, verifyProjectChat }: RemoteRunInput): Promise<RemoteExecutionOutcome> {
    // A conversation run carries only a marker; its request and run id are the launch's.
    const message = !routing.conversation && deps.messageLaunch ? await deps.messageLaunch(ledgerRunId, routing, verifyProjectChat) : undefined
    const launch = routing.conversation ? claimConversationLaunch(deps.managedLaunch, routing) : message?.launch
    if (routing.projectChat && (!launch || launch.managedConversation.conversationId !== routing.projectChat.conversationId ||
        message?.permissionMode !== (routing.permissionMode ?? 'default'))) {
      const error = new Error('invalid_message_target')
      launch?.failed(error)
      throw error
    }
    const prompt = message?.wakePrompt ?? (typeof routing.prompt === 'string' ? routing.prompt.trim() : '')
    if (prompt.length === 0 && !launch) throw new Error('remote_run_missing_prompt')
    const scryRunId = launch?.managedConversation.runId ?? nextScryRunId()
    // Only a migration verified by resolveLegacyRotomBinding carries the legacy Pi profile; the
    // projection must not infer a Rotom successor from profile names alone. That proof belongs
    // only to the exact native session this launch resumes, and is announced at most once.
    const legacyRotomFrom = launch?.managedConversation.legacyRotomFrom
    const resumedSessionId = launch?.managedConversation.resumeSessionId
    const legacySessionId = legacyRotomFrom && resumedSessionId ? resumedSessionId : undefined
    let legacyMigrationAnnounced = false
    let launchStarted = false
    const resume = typeof routing.resume === 'string' ? routing.resume.trim() : ''
    const routedAttachments = routing.attachments ?? []
    const attachments: AgentInputAttachment[] = routedAttachments
      .filter((item) => item.kind === 'image')
      .map((item) => ({ kind: 'image', name: item.name, mimeType: item.mimeType as AgentInputAttachment['mimeType'], dataBase64: item.dataBase64, size: item.size }))
    const textFiles = routedAttachments.filter((item) => item.kind === 'text')
    const providerPrompt = textFiles.length === 0 ? prompt : [prompt, textFiles.map((file) => {
      const content = Buffer.from(file.dataBase64, 'base64').toString('utf8')
      return `<scry_attached_file name=${JSON.stringify(file.name)} mime=${JSON.stringify(file.mimeType)}>\n${content}\n</scry_attached_file>`
    }).join('\n\n')].join('\n\n')
    const outputByMessageId = new Map<string, string>()
    let sawAssistantText = false
    const onTraceEvent = (ev: TraceEvent): void => {
      const chunk = traceEventToOutputChunk(ev)
      const messageId = typeof ev.messageId === 'string' ? ev.messageId : undefined
      const replaces = ev.runtimeMetadata?.replacesStreamedText === true
      if (replaces && messageId && ev.stage === 'text' && ev.text === '') outputByMessageId.delete(messageId)
      if (ev.stage === 'runtime:controls') progress(marker({ event: 'started', controls: ev.input }))
      if (ev.kind === 'harness' && ev.stage === 'result') {
        if (!ev.isError && !sawAssistantText && typeof ev.text === 'string' && ev.text.length > 0) {
          sawAssistantText = true
          output({ kind: 'output', text: ev.text })
        }
        progress(marker({ event: 'result', isError: Boolean(ev.isError) }))
      }
      if (!chunk) { activity?.(); return }
      let forwarded = chunk
      if (chunk.kind === 'output' && messageId) {
        const previous = outputByMessageId.get(messageId)
        if (replaces && previous !== undefined) {
          if (previous === chunk.text) return
          if (chunk.text.startsWith(previous)) forwarded = { ...chunk, text: chunk.text.slice(previous.length) }
          else if (typeof ev.runtimeMetadata?.genuineStreamDelta === 'string' && ev.runtimeMetadata.genuineStreamDelta.length > 0) forwarded = { ...chunk, text: ev.runtimeMetadata.genuineStreamDelta }
        }
        outputByMessageId.set(messageId, replaces ? chunk.text : ev.stage === 'text_delta' ? `${previous ?? ''}${chunk.text}` : chunk.text)
      }
      if (forwarded.text.length > 0) {
        if (forwarded.kind === 'output') sawAssistantText = true
        output(forwarded)
      }
    }
    const binding = { event: 'bound', ledgerRunId, scryRunId, providerId: routing.providerId,
      ...(routing.agentProfileId ? { agentProfileId: routing.agentProfileId } : {}) }
    progress(marker({ ...binding, cwd: routing.cwd }))
    if (resume) progress(marker({ event: 'session', externalSessionId: resume, resumed: true }))
    let lastWorkspaceProgressStage: WorkspacePrepareProgress['stage'] | undefined
    let lastWorkspaceProgressAt = 0
    let lastWorkspaceProgressPercent = -1
    const onWorkspaceProgress = (snapshot: WorkspacePrepareProgress): void => {
      const now = Date.now()
      const stageChanged = snapshot.stage !== lastWorkspaceProgressStage
      const percent = snapshot.checkout?.percent ?? -1
      const finishedCheckout = percent >= 100 && lastWorkspaceProgressPercent < 100
      if (!stageChanged && !finishedCheckout && (percent === lastWorkspaceProgressPercent || now - lastWorkspaceProgressAt < 200)) return
      lastWorkspaceProgressStage = snapshot.stage
      lastWorkspaceProgressAt = now
      lastWorkspaceProgressPercent = percent
      progress(marker({ event: 'workspaceProgress', progress: snapshot }))
    }
    try {
      const completion = await deps.startAppRun!({
        runId: scryRunId,
        ledgerRunId,
        // Arrived through the ledger, whatever the grant's scope: semantics that differ
        // by scope read `grantScope`, never this.
        origin: 'remote',
        request: launch?.request ?? {
          prompt, providerId: routing.providerId as AgentStartRequest['providerId'],
          // An App submit may name no directory; the App then uses its own current
          // workspace. Sending an empty string would make the App treat it as a path.
          ...(routing.cwd ? { cwd: routing.cwd } : {}),
          ...(routing.agentProfileId ? { agentProfileId: routing.agentProfileId } : {}),
          // A worktree start is always a fresh session in the prepared workspace.
          ...(resume ? { expectedExternalSessionId: resume } : routing.workspace ? { expectedExternalSessionId: null } : {}),
          ...(routing.expectedExternalSessionId ? { expectedExternalSessionId: routing.expectedExternalSessionId } : {}),
          ...(routing.forkLastTurn ? { forkLastTurn: routing.forkLastTurn } : {}),
          ...(routing.restartLastTurn ? { restartLastTurn: routing.restartLastTurn } : {}),
          attachments,
          ...(routing.modelId ? { model: { id: routing.modelId, ...(routing.modelProviderId ? { providerId: routing.modelProviderId } : {}) } } : {}),
          ...(routing.effort ? { effort: routing.effort } : {}), ...(routing.permissionMode ? { permissionMode: routing.permissionMode } : {}),
          ...(routing.runtimeProvider ? { runtimeProvider: routing.runtimeProvider as AgentStartRequest['runtimeProvider'] } : {}),
          ...(routing.workspace ? { workspace: routing.workspace } : {})
        },
        ...(!launch && providerPrompt !== prompt ? { providerPrompt } : {}),
        ...(launch ? { managedConversation: launch.managedConversation } : {}),
        // Admission passed and the run is registered: the moment an in-process start
        // returns. A refusal before it (trust gate, session conflict) ends the intent
        // failed with no `admitted`, so the App rejects the start instead of following it.
        onStarted: (runId: string) => {
          accepted?.()
          progress(marker({ event: 'admitted', ledgerRunId, scryRunId: runId }))
          if (launch) { launchStarted = true; launch.started(runId) }
        },
        stopSignal: stopSignal ?? new AbortController().signal,
        requestUserInput: async (question, signal) => {
          if (!requestUserInput) throw new Error('remote_interactive_input_unsupported')
          return requestUserInput(question, signal)
        },
        onTraceEvent,
        onSession: (externalSessionId) => {
          const migration = legacyRotomFrom && !legacyMigrationAnnounced && externalSessionId === legacySessionId
            ? legacyRotomFrom : undefined
          if (migration) legacyMigrationAnnounced = true
          progress(marker({
            event: 'session', externalSessionId,
            ...(migration ? { legacyRotomFrom: migration } : {})
          }))
        },
        // A worktree start runs outside the submitted project: the device follows the run's
        // own cwd, re-announced once the prepared workspace is registered.
        onRegistered: ({ cwd }) => {
          if (cwd !== routing.cwd) progress(marker({ ...binding, cwd }))
        },
        ...(routing.workspace ? { onWorkspaceProgress } : {}),
        permissionModeOverride: message?.permissionMode ?? (grantScope === 'local' ? undefined : deps.permissionModeOverride),
        ...(grantScope ? { grantScope } : {})
      })
      if (completion.recording === 'failed') throw new Error(completion.error ?? 'remote_recording_failed')
      if (completion.status === 'failed') throw new Error(completion.error ?? 'provider_run_failed')
      progress(marker({ event: 'settled', status: completion.status }))
      if (completion.status === 'cancelled' || completion.status === 'interrupted') return 'cancelled'
    } catch (error) {
      // Before registration the send still waits on this launch; afterwards the run's
      // own conversation settlement records the outcome.
      if (launch && !launchStarted) launch.failed(error)
      progress(marker({ event: 'settled', status: 'failed' }))
      throw error
    }
  }

}
