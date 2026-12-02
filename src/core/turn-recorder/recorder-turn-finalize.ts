import { join } from 'node:path'
import type { TraceEvent, TurnDiffSnapshot } from '../../shared/trace.js'
import { disabled, evidenceCodeFields, evidenceReasonCodes, partial, unavailable, type AgentTurnRecord, type ReasonCode } from '../../shared/turn-record.js'
import { aggregateTurnEvidence } from './aggregate.js'
import { isCodexAppContextInput } from './recorder-codex-user-input.js'
import { cancelGitTurnDiff } from './git.js'
import { appendRotatingLog, writeJsonAtomic } from './io.js'
import { commitRecord, clearRuntimeTurn, stableHash } from './store.js'
import { releaseStaleAttention, recorderOpenPath as openPath, recorderSessionRoot as sessionRoot, recorderStatePath as statePath, recorderTurnRoot as turnRoot, type RecorderOpenTurnState as OpenTurnState } from './runtime-state.js'
import type { RecorderEnablement } from './config.js'
import type { RecorderHookResult, TranscriptRead } from './recorder-contracts.js'
import { readStoredEvents, mergeTurnTraceEvents, dedupeTraceEvents } from './recorder-trace-merge.js'
import { stableTranscript } from './recorder-transcript-cache.js'
import { observePendingQoderTranscript, PENDING_QODER_TRANSCRIPT_REASON } from './pending-qoder-transcript.js'
import { captureTurnInitializationIssue, degradeEvidenceSections, persistRecorderEventContent, resolveTurnEnd, nextSessionState } from './recorder-turn-state.js'
import { unmatchedIdentityReason } from './recorder-transcript-background.js'
import { applyContinuationEvidence, applyForcedEvidence, forcedIdentityWindow, recordStartedAt, sealedSegment, segmentTranscriptView, transcriptSourceEvents } from './recorder-segment.js'
import { newWorktreeTurnDiffs } from './recorder-worktree-diff.js'
import { collectTurnDiffs, releaseSegmentChain, segmentFreeze } from './recorder-segment-diff.js'
import { qoderTranscriptReplyComplete, rememberQoderRequest } from './qoder-stop-evidence.js'
import { rm } from 'node:fs/promises'
import { applyCaptureBaselineCaveat, applyDiffExcludeEvidence } from './record-capture-metadata.js'
import { transcriptTurnEvidence } from './recorder-transcript-evidence.js'
import { turnRecordDraft } from './recorder-record-draft.js'
import { recordLaunchClientSource } from './launch-client.js'
import { commitDeliveryBaseline } from './commit-hook-activate.js'

export async function finalizeOpenTurn(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  open: OpenTurnState,
  payload: Record<string, unknown>,
  fallbackStatus: AgentTurnRecord['status'],
  options: {
    allowUnstableTranscript?: boolean
    superseded?: boolean
    forcedReason?: string
    forcedSealCode?: ReasonCode
    transcriptUnavailable?: string
    /** Already verified from an exact Codex terminal row; do not reparse the capped window. */
    terminalOnlyTranscript?: TranscriptRead
    retainTurnRoot?: boolean
    env?: NodeJS.ProcessEnv
  } = {}
): Promise<RecorderHookResult> {
  const root = sessionRoot(enablement.dataRoot, open.provider, open.sessionId)
  const runId = `${open.provider}:${open.sessionId}:${open.generation}`
  const continuation = open.continuation
  const unobservedTranscript = {
    stable: true,
    observed: false,
    complete: false,
    events: [] as TraceEvent[],
    observable: {
      tools: false,
      skills: false,
      mcps: false,
      hooks: false,
      usage: false,
      files: false,
      errors: false
    }
  }
  await observePendingQoderTranscript(open)
  const pendingTranscript = !!open.pendingQoderTranscriptPath && !open.transcriptPath
  let transcript: TranscriptRead = options.terminalOnlyTranscript ?? (options.transcriptUnavailable
    ? unobservedTranscript
    : open.transcriptPath
      ? await stableTranscript(
          open.transcriptPath,
          runId,
          open.provider,
          continuation ? undefined : open.promptHash,
          continuation?.providerTurnId ?? open.providerTurnId,
          open.transcriptStartOffset,
          continuation ? undefined : open.requestSetId,
          open.sessionId,
          enablement.workspaceRoot,
          open.piTranscriptAnchor,
          open.captureTranscriptEndOffset,
          enablement.dataRoot
        )
      : {
          ...unobservedTranscript,
          transcriptUnread: true,
          complete: !pendingTranscript,
          ...(pendingTranscript ? { incompleteReasons: [PENDING_QODER_TRANSCRIPT_REASON] } : {})
        })
  if (!transcript.stable && !options.allowUnstableTranscript) return { status: 'pending', reason: 'transcript is still changing' }
  let identityUnmatched = false
  const matchedStop = open.provider === 'qoder' && open.qoderRequestStopConfirmed && !options.forcedReason
  const lacksMatchedQoderTranscript = matchedStop && transcript.identityMatched !== true
  const lacksFinalQoderReply = matchedStop && transcript.identityMatched === true && !qoderTranscriptReplyComplete(transcript)
  const waitEnd = options.superseded ? 'the next prompt arrived'
    : open.qoderStopTranscriptDeadlineMs == null ? 'no recovery poll was scheduled'
    : Date.now() >= open.qoderStopTranscriptDeadlineMs ? 'the 10-second wait expired' : undefined
  if (lacksMatchedQoderTranscript && !waitEnd) {
    return { status: 'pending', reason: 'target turn is not present in transcript snapshot' }
  }
  if (lacksFinalQoderReply && !waitEnd) {
    return { status: 'pending', reason: 'Qoder matched Stop is waiting for its final transcript reply' }
  }
  const hasTranscriptUsage = transcript.events.some((event) =>
    event.kind === 'harness' && (event.stage === 'result' || event.stage === 'usage_baseline_missing')
  )
  const hasTranscriptActivity = transcript.events.some((event) =>
    event.kind === 'model' || event.kind === 'tool' || event.kind === 'skill' || event.kind === 'agent'
  )
  if (
    open.provider === 'codex' &&
    !options.forcedReason &&
    !options.terminalOnlyTranscript &&
    !options.transcriptUnavailable &&
    open.captureTranscriptEndOffset == null &&
    transcript.observed &&
    transcript.identityMatched !== false &&
    transcript.terminalStatus !== 'interrupted' &&
    transcript.terminalStatus !== 'failed' &&
    hasTranscriptActivity &&
    !hasTranscriptUsage &&
    open.codexStopUsageDeadlineMs != null &&
    !options.superseded &&
    Date.now() < open.codexStopUsageDeadlineMs
  ) {
    const storedForUsage = await readStoredEvents(join(turnRoot(root, open.generation), 'events'))
    if (!storedForUsage.some((event) => event.kind === 'harness' && (event.stage === 'result' || event.stage === 'credit_usage'))) {
      return { status: 'pending', reason: 'Codex Stop is waiting for late token_count usage frame' }
    }
  }
  const unreadReason = lacksMatchedQoderTranscript && transcript.transcriptUnread
    ? `Qoder matched Stop: transcript was not readable when ${waitEnd}` : undefined
  const incompleteReplyReason = lacksFinalQoderReply
    ? `Qoder matched Stop: final reply was missing when ${waitEnd}` : undefined
  if (incompleteReplyReason || unreadReason) {
    transcript = {
      ...transcript,
      complete: false,
      incompleteReasons: [...(transcript.incompleteReasons ?? []), (incompleteReplyReason ?? unreadReason)!]
    }
  }
  const unmatchedReason = options.transcriptUnavailable ?? unmatchedIdentityReason(open, options.forcedReason) ??
    (lacksMatchedQoderTranscript && !unreadReason ? `Qoder matched Stop: transcript identity did not match when ${waitEnd}` : undefined)
  let retainedWindow = false
  if (!options.terminalOnlyTranscript && (!unreadReason &&
    (transcript.identityMatched === false || lacksMatchedQoderTranscript) || options.transcriptUnavailable)) {
    if (!unmatchedReason) return { status: 'pending', reason: 'target turn is not present in transcript snapshot' }
    identityUnmatched = true
    if (open.qoderRequestStopConfirmed) transcript = unobservedTranscript
    else if (!options.transcriptUnavailable) {
      const window = await forcedIdentityWindow(open, runId, enablement.workspaceRoot)
      retainedWindow = window.retained
      transcript = window.transcript
    }
  }
  const view = segmentTranscriptView(open, transcript)
  transcript = view.transcript
  const ownsTranscriptRows = view.ownsRows
  const effectiveProviderTurnId = continuation ? undefined : open.providerTurnId ?? transcript.providerTurnId
  const contentPolicy = open.toolContentPolicy ?? enablement.config.capture
  const storedEvents = await readStoredEvents(join(turnRoot(root, open.generation), 'events'))
  const transcriptEvents = await persistRecorderEventContent(
    transcript.events,
    contentPolicy,
    'provider_transcript',
    enablement.dataRoot
  )
  const mergedEvents = mergeTurnTraceEvents(storedEvents, transcriptEvents, transcript.toolStreamComplete === true)
  const initializationIssue = open.capture ? captureTurnInitializationIssue(open, enablement) : undefined
  const hasCompletedBaseline = open.captures.some(({ capture }) => capture.status === 'ready')
  const hasUnstartedBaseline = open.captures.some(({ capture }) => capture.reason === 'no_baseline')
  const discardDiff = !!options.forcedReason || identityUnmatched
  if (discardDiff || open.terminalDiffs) {
    await Promise.all(open.captures.map(async ({ repository, capture }) => {
      try {
        await cancelGitTurnDiff(capture)
      } catch {
        const frozen = open.terminalDiffs?.find(item => item.repository === repository)
        if (frozen) frozen.snapshot.cleanup = 'failed'
      }
    }))
  }
  const worktreeDiffs: Promise<TurnDiffSnapshot[]> = !enablement.config.capture.diff || discardDiff || open.terminalDiffs
    ? Promise.resolve([])
    : newWorktreeTurnDiffs(enablement, open, mergedEvents)
  const frozen = segmentFreeze({
    enabled: enablement.config.capture.diff,
    open,
    gaveUp: discardDiff
  })
  const collected = discardDiff
    ? { diffs: [] as TurnDiffSnapshot[], frozen: undefined, outsideWriteCount: 0, hasLateCapturedBaseline: false }
    : await collectTurnDiffs({ enablement, open, mergedEvents, hookEvents: storedEvents, worktreeDiffs, frozen })
  const diffs = collected.diffs
  const sealedFrozen = collected.frozen
  const diffEvents: TraceEvent[] = diffs.map((turnDiff, index) => ({
    id: `diff-${open.generation}-${index}`,
    ts: turnDiff.afterAt,
    runId,
    kind: 'harness',
    stage: 'turn_diff',
    turnDiff
  }))
  const startedAt = recordStartedAt(open, transcript.startedAt)
  const end = resolveTurnEnd(
    open, startedAt, transcript, mergedEvents,
    options.forcedReason ? 'expired' : undefined,
    options.forcedReason
  )
  const completedAt = end.completedAt
  const startedMs = Date.parse(startedAt)
  const completedMs = Date.parse(completedAt)
  const wallDurationMs = Number.isFinite(startedMs) && Number.isFinite(completedMs) && completedMs >= startedMs
    ? completedMs - startedMs
    : undefined
  const wallEvents: TraceEvent[] = wallDurationMs == null ? [] : [{
    id: `turn-wall-${open.generation}`,
    ts: completedAt,
    runId,
    kind: 'harness',
    stage: 'turn_wall',
    durationMs: wallDurationMs,
    runtimeMetadata: { source: 'recorder_observed_wall' }
  }]
  const events = dedupeTraceEvents([...mergedEvents, ...wallEvents, ...diffEvents])
  const hasUsage = events.some((event) => event.kind === 'harness' && (event.stage === 'result' || event.stage === 'credit_usage'))
  const hasToolEvidence = events.some((event) =>
    event.stage !== 'tool_result' && ['tool', 'skill', 'agent'].includes(event.kind) && !!(event.tool || event.name)
  )
  const hasHookEvidence = events.some((event) => event.kind === 'hook')
  let userText = open.provider === 'qoder' || open.provider === 'claude'
    ? open.prompt ?? transcript.userText
    : transcript.userText ?? open.prompt
  if (open.provider === 'codex' && userText && isCodexAppContextInput(userText)) userText = undefined
  const evidence = aggregateTurnEvidence({
    provider: open.provider,
    userText,
    events,
    source: transcript.observed ? 'provider_transcript+lifecycle_hooks' : 'lifecycle_hooks',
    toolContentPolicy: open.toolContentPolicy ?? enablement.config.capture,
    observable: {
      assistant: transcript.observed || events.some((event) => event.kind === 'model' && event.stage === 'text'),
      tools: hasToolEvidence || transcript.observable.tools,
      skills: events.some((event) => event.kind === 'skill') || transcript.observable.skills,
      mcps: events.some((event) => event.kind === 'tool' && event.isMcp) || transcript.observable.mcps,
      hooks: enablement.config.capture.hooks && (hasHookEvidence || transcript.observable.hooks),
      usage: hasUsage || transcript.observable.usage,
      files: events.some((event) => !!event.filePath && !!event.fileOp) || transcript.observable.files,
      errors: hasToolEvidence || transcript.observable.errors || events.some((event) =>
        event.kind === 'harness' && event.stage === 'task_error' && event.isError === true
      ),
      interventions: transcript.observed && (open.provider === 'claude' || open.provider === 'qoder'),
      diff: enablement.config.capture.diff
    }
  })
  if (transcript.complete === false) {
    degradeEvidenceSections(
      evidence,
      transcript.incompleteReasons?.length
        ? `transcript snapshot was incomplete: ${transcript.incompleteReasons.join('; ')}`
        : 'transcript snapshot was incomplete or one or more child agent transcripts were unavailable'
    )
  }
  applyContinuationEvidence(evidence, open, ownsTranscriptRows, enablement.config.capture.diff)
  applyForcedEvidence(
    evidence, options.forcedReason, identityUnmatched, unmatchedReason, retainedWindow,
    enablement.config.capture.diff && open.captures.some(({ capture }) => capture.status === 'ready'),
    options.forcedSealCode
  )
  if (options.transcriptUnavailable) {
    degradeEvidenceSections(evidence, options.transcriptUnavailable)
    evidence.diff = unavailable(options.transcriptUnavailable, evidence.diff.source, ['transcript_unavailable'])
  }
  const baselineIssue = initializationIssue ?? (hasUnstartedBaseline
    ? 'capture baseline initialization stopped before all repositories started'
    : undefined)
  if (baselineIssue && enablement.config.capture.diff) {
    const reason = [baselineIssue, evidence.diff.omissionReason].filter(Boolean).join('; ')
    const codes = ['initialization_interrupted' as const, ...evidenceReasonCodes(evidence.diff)]
    const { omissionCodes: _omission, reasonCodes: _reason, ...baseDiff } = evidence.diff
    evidence.diff = hasCompletedBaseline && evidence.diff.value
      ? partial(evidence.diff.value, evidence.diff.source, reason, 'exact', codes)
      : { ...baseDiff, status: 'unavailable', quality: 'unavailable', omissionReason: reason, ...evidenceCodeFields(codes) }
  }
  if (open.repositoryDiscovery) {
    const discovery = {
      ...open.repositoryDiscovery,
      requestedRoots: [...new Set(open.captures.map(capture => capture.repository))]
    }
    if (
      enablement.config.capture.diff &&
      evidence.diff.status === 'unavailable' &&
      !evidence.diff.value?.length &&
      open.captures.length === 0 &&
      !options.forcedReason &&
      !options.transcriptUnavailable &&
      !identityUnmatched &&
      !initializationIssue &&
      open.repositoryDiscovery.depthLimitedDirectories > 0
    ) {
      evidence.diff = unavailable(
        'no Git repository was found within the configured discovery depth',
        evidence.diff.source,
        ['discovery_depth_limited']
      )
    }
    evidence.diff.discovery = discovery
  }
  if (enablement.config.capture.diff && collected.hasLateCapturedBaseline && evidence.diff.status === 'available' && evidence.diff.value) {
    const discovery = evidence.diff.discovery
    evidence.diff = partial(
      evidence.diff.value,
      evidence.diff.source,
      'one or more repository baselines were taken after a write targeting that repository had started',
      evidence.diff.quality,
      ['baseline_after_turn_start']
    )
    if (discovery) evidence.diff.discovery = discovery
  }
  const outsideWorkspaceWrites = Math.max(open.outsideWorkspaceWriteCount ?? 0, collected.outsideWriteCount)
  if (enablement.config.capture.diff && outsideWorkspaceWrites > 0) {
    const note = `${outsideWorkspaceWrites} file write(s) targeted paths outside the workspace root and were excluded from diff capture`
    const reason = [evidence.diff.omissionReason, note].filter(Boolean).join('; ')
    const codes = [...evidenceReasonCodes(evidence.diff), 'outside_workspace_write' as const]
    const discovery = evidence.diff.discovery
    if (evidence.diff.status === 'available' && evidence.diff.value) {
      evidence.diff = partial(evidence.diff.value, evidence.diff.source, note, evidence.diff.quality, codes)
    } else if (evidence.diff.status === 'partial' && evidence.diff.value) {
      evidence.diff = partial(evidence.diff.value, evidence.diff.source, reason, evidence.diff.quality, codes)
    } else if (evidence.diff.status === 'unavailable') {
      const { omissionCodes: _omission, reasonCodes: _reason, ...baseDiff } = evidence.diff
      evidence.diff = {
        ...baseDiff,
        omissionReason: reason,
        ...evidenceCodeFields(codes)
      }
    }
    if (discovery) evidence.diff.discovery = discovery
  }
  applyCaptureBaselineCaveat(evidence, open.capture, startedAt, { open, transcript })
  applyDiffExcludeEvidence(evidence)
  if ((diffs.length > 0 || evidence.diff.discovery) && !evidence.diff.source.includes('repository_discovery')) {
    evidence.diff.source.push('repository_discovery')
  }
  if (!enablement.config.capture.prompt) evidence.user = disabled('prompt capture disabled by config')
  if (!enablement.config.capture.assistant) {
    evidence.assistant = disabled('assistant capture disabled by config')
    evidence.modelSegments = disabled('assistant capture disabled by config')
  }
  if (!enablement.config.capture.hooks) evidence.hooks = disabled('hook capture disabled by config')
  const transcriptEvidence = await transcriptTurnEvidence({
    open,
    enablement,
    transcript,
    contentPolicy,
    pendingTranscript,
    ...(unreadReason ? { unreadReason } : {}),
    ...(incompleteReplyReason ? { incompleteReplyReason } : {}),
    ...(options.transcriptUnavailable ? { transcriptUnavailable: options.transcriptUnavailable } : {}),
    ...(options.terminalOnlyTranscript ? { terminalOnlyTranscript: options.terminalOnlyTranscript } : {})
  })
  const recordId = stableHash({
    workspace: enablement.config.workspaceId,
    provider: open.provider,
    sessionId: open.sessionId,
    generation: open.generation,
    startedAt: open.startedAt
  }).slice(0, 32)
  const draft = turnRecordDraft({
    open, enablement, storedEvents, evidence, transcript, transcriptEvidence, end, startedAt, completedAt,
    startedMs, completedMs, recordId, payload, fallbackStatus,
    ...(effectiveProviderTurnId ? { effectiveProviderTurnId } : {})
  })
  const committed = await commitRecord(enablement.dataRoot, draft, open.uploadEnvironment,
    await commitDeliveryBaseline(enablement, options.env ?? process.env))
  if (open.launchClient) {
    await recordLaunchClientSource(enablement.dataRoot, {
      schemaVersion: 1,
      recordId: committed.record.recordId,
      provider: open.provider,
      sessionId: open.sessionId,
      generation: open.generation,
      client: open.launchClient
    })
  }
  const session = await nextSessionState(enablement.dataRoot, root, open.provider, open.sessionId)
  const committedProviderTurnIds = effectiveProviderTurnId
    ? [...new Set([...(session.committedProviderTurnIds ?? []), effectiveProviderTurnId])].slice(-200)
    : session.committedProviderTurnIds
  const measured = transcript.observed && transcript.identityMatched !== false && !options.forcedReason
  const sealedBoundary = measured
    ? (continuation?.publishedEvents ?? 0) + transcriptSourceEvents(transcript.events).length
    : undefined
  const chainStores = open.managedByScry
    ? session.chainStores
    : await releaseSegmentChain(root, session, sealedFrozen, !!open.continuation)
  await writeJsonAtomic(statePath(root), {
    ...rememberQoderRequest(session, open),
    lastCommittedRecordId: committed.record.recordId,
    ...(committedProviderTurnIds ? { committedProviderTurnIds } : {}),
    lastSegment: {
      ...sealedSegment(open, committed.record.recordId, completedAt, view.providerTurnId ?? transcript.providerTurnId, sealedBoundary),
      ...(sealedFrozen?.length ? { frozenDiffs: sealedFrozen } : {})
    },
    ...(chainStores ? { chainStores } : {})
  }, { sync: false })
  await rm(openPath(root), { force: true })
  if (!options.retainTurnRoot) await clearRuntimeTurn(enablement.dataRoot, turnRoot(root, open.generation))
  await releaseStaleAttention(enablement.dataRoot, open.provider, root).catch(error => appendRotatingLog(
    join(enablement.dataRoot, 'logs', 'recorder.log'),
    `${new Date().toISOString()} WARN attention cleanup: ${error instanceof Error ? error.message : String(error)}`
  ).catch(() => undefined))
  return { status: committed.status, record: committed.record }
}
