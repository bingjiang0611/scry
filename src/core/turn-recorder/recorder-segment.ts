import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProviderId } from '../../shared/provider.js'
import type { TraceEvent } from '../../shared/trace.js'
import { evidenceReasonCodes, partial, unavailable, type ReasonCode, type TurnEvidence, type TurnRole } from '../../shared/turn-record.js'
import { readJson, writeJsonAtomic } from './io.js'
import {
  recorderOpenPath as openPath, recorderSessionRoot as sessionRoot, recorderStatePath as statePath, recorderTurnRoot as turnRoot,
  type RecorderOpenTurnState as OpenTurnState, type RecorderSealedSegment, type RecorderSessionState as SessionState
} from './runtime-state.js'
import type { RecorderEnablement } from './config.js'
import {
  BACKGROUND_WAKE_PROVIDERS, explicitTimestampOf, providerTurnIdOf, stringAt, terminalStatus, timestampOf,
  transcriptPathOf,
  type RecorderHookInput, type RecorderHookResult, type TranscriptRead
} from './recorder-contracts.js'
import { beginOpenTurn, degradeEvidenceSections, storeLifecycleEvent } from './recorder-turn-state.js'
import { hostProcessChain, validHostChain } from './host-process.js'
import { degradeUnmatchedIdentity, emptyTranscript, retainedWindowTranscript } from './recorder-transcript-background.js'
import { resumeAfterStorage, snapshotSessionNetDiff } from './git.js'
import { segmentFreeze } from './recorder-segment-diff.js'
import { terminalSnapshot } from './git-capture.js'
import { logQoderStopHold } from './qoder-stop-evidence.js'

export type SealHoldReason = NonNullable<OpenTurnState['deferredTerminalReason']>

export const CONTINUATION_ROLE_SOURCE = 'recorder_background_wake'
export const CONTINUATION_USER_REASON =
  'this segment was continued by a background task notification, so it has no user prompt'
export const CONTINUATION_NO_BASELINE_REASON =
  'the segment this continues published no end state for this repository, so its changes cannot be separated from this segment'

export function continuationRole(open: OpenTurnState): TurnRole | undefined {
  if (!open.continuation) return undefined
  return { role: 'continuation', source: CONTINUATION_ROLE_SOURCE, parentId: open.continuation.rootRecordId }
}

export async function holdSeal(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  root: string,
  open: OpenTurnState,
  input: RecorderHookInput,
  reason: SealHoldReason,
  terminalAt: string,
  qoder?: { attribution: 'unproven' | 'matched'; nativeId?: string }
): Promise<RecorderHookResult> {
  const eventId = await storeLifecycleEvent(enablement, open, input.event, input.payload)
  open.status = 'closing'
  open.closingAt = terminalAt
  open.terminalAt = terminalAt
  open.terminalAtSource = qoder?.nativeId && explicitTimestampOf(input.payload)
    ? 'provider_terminal_event' : 'recorder_observed_terminal'
  open.endReason ??= 'provider_terminal'
  const frozen = segmentFreeze({ enabled: enablement.config.capture.diff, open, gaveUp: false })
  open.terminalDiffs = await Promise.all(open.captures.map(async ({ repository, capture }) => {
    const started = Date.now()
    try {
      const snapshot = await snapshotSessionNetDiff({ ...capture, opChain: undefined, finishPromise: undefined }, undefined, {
        deferRepositoryLocation: true,
        patchExcludeBasenames: enablement.config.capture.patchExcludeBasenames,
        diffExclude: [...(enablement.config.capture.diffExclude ?? []), ...(open.capture?.diffExclude ?? [])],
        completePatches: true,
        ...(frozen ? { onAfter: frozen.option(repository) } : {})
      })
      return { repository, snapshot }
    } catch {
      return {
        repository,
        snapshot: terminalSnapshot(capture, 'unavailable', 'git_error', [], terminalAt, Date.now() - started, 'failed')
      }
    }
  }))
  if (frozen) {
    const sealed = frozen.list()
    if (sealed.length) open.frozenDiffs = sealed
  }
  open.terminalFallbackStatus ??= terminalStatus(input.payload, 'completed')
  if (reason === 'pending_background_tasks') {
    open.stopObservedAt = terminalAt
    open.stopObservedAtSource = explicitTimestampOf(input.payload) ? 'provider_terminal_event' : 'recorder_observed_terminal'
  }
  open.deferredTerminalAt = new Date().toISOString()
  open.deferredTerminalEventId = eventId
  open.deferredTerminalReason = reason
  open.deferredTerminalFirstAt = open.deferredTerminalAt
  open.deferredQoderStopAttribution = qoder?.attribution
  open.deferredQoderNativeStopId = qoder?.nativeId
  await writeJsonAtomic(openPath(root), open)
  await logQoderStopHold(enablement.dataRoot, open, 'deferred')
  return reason === 'pending_background_tasks'
    ? { status: 'pending', reason: 'background tasks launched by this turn have not reported; sealing after the silence window' }
    : { status: 'pending', reason: 'unidentified early terminal deferred for stale-event protection' }
}

export async function refreshSealWindow(root: string, open: OpenTurnState): Promise<void> {
  if (!open.deferredTerminalEventId) return
  open.deferredTerminalAt = new Date().toISOString()
  await writeJsonAtomic(openPath(root), open, { sync: false })
}

export async function revokeSeal(root: string, open: OpenTurnState, persist = true): Promise<void> {
  if (open.deferredTerminalEventId) {
    await rm(join(turnRoot(root, open.generation), 'events', `${open.deferredTerminalEventId}.json`), { force: true })
  }
  open.status = 'open'
  delete open.closingAt
  delete open.terminalAt
  delete open.terminalAtSource
  delete open.terminalFallbackStatus
  delete open.endReason
  delete open.deferredTerminalAt
  delete open.deferredTerminalEventId
  delete open.deferredTerminalReason
  delete open.deferredTerminalFirstAt
  delete open.deferredQoderStopAttribution
  delete open.deferredQoderNativeStopId
  delete open.qoderRequestStopConfirmed
  delete open.qoderStopTranscriptDeadlineMs
  delete open.terminalDiffs
  for (const { capture } of open.captures) resumeAfterStorage(capture)
  delete open.frozenDiffs
  delete open.terminalIdentityConfirmedBySessionEnd
  if (open.provider !== 'qoder') delete open.staleTerminalProtection
  if (persist) await writeJsonAtomic(openPath(root), open, { sync: false })
}

export function holdsStopForBackgroundWork(provider: ProviderId): boolean {
  return BACKGROUND_WAKE_PROVIDERS.has(provider)
}

export async function beginContinuationTurn(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  input: RecorderHookInput,
  sessionId: string
): Promise<OpenTurnState | undefined> {
  const { provider, event, payload } = input
  const root = sessionRoot(enablement.dataRoot, provider, sessionId)
  const session = await readJson<SessionState>(statePath(root))
  const previous = session?.lastSegment
  if (!previous) return undefined
  const transcriptPath = transcriptPathOf(payload) ?? previous.transcriptPath
  const requestSetId = stringAt(payload, 'request_set_id', 'requestSetId')
  const providerTurnId = providerTurnIdOf(payload, provider)
  const explicitHost = validHostChain(input.hostChain)
  const host = explicitHost ?? (input.ancestryFromPid ? await hostProcessChain(input.ancestryFromPid, { provider }) : undefined)
  const hostSource = explicitHost
    ? (input.hostChainSource ?? 'explicit')
    : host?.length
      ? 'provider-truncated' as const
      : undefined
  const open = await beginOpenTurn(
    enablement, provider, sessionId, event, payload,
    false, false, input.uploadEnvironment, input.capture,
    { startedAt: timestampOf(payload), ...(providerTurnId ? { providerTurnId } : {}) },
    {
      rootRecordId: previous.rootRecordId,
      sealedRecordId: previous.recordId,
      ...(previous.publishedEvents != null ? { publishedEvents: previous.publishedEvents } : {}),
      ...(previous.providerTurnId ? { providerTurnId: previous.providerTurnId } : {}),
      ...(requestSetId ? { requestSetId } : {})
    },
    host,
    input.launchClient,
    hostSource
  )
  if (transcriptPath && open.transcriptPath !== transcriptPath) {
    open.transcriptPath = transcriptPath
    await writeJsonAtomic(openPath(root), open, { sync: false })
  }
  await storeLifecycleEvent(enablement, open, event, payload)
  return open
}

export function segmentTranscriptView(open: OpenTurnState, transcript: TranscriptRead): {
  transcript: TranscriptRead
  ownsRows: boolean
  providerTurnId?: string
  requestSetId?: string
} {
  if (!open.continuation) {
    return {
      transcript,
      ownsRows: true,
      ...(open.providerTurnId ? { providerTurnId: open.providerTurnId } : {}),
      ...(open.requestSetId ? { requestSetId: open.requestSetId } : {})
    }
  }
  const published = open.continuation.publishedEvents
  const measurable = published != null && transcript.identityMatched !== false
  return {
    transcript: measurable
      ? { ...transcript, events: transcriptSourceEvents(transcript.events).slice(published) }
      : { ...transcript, complete: false },
    ownsRows: measurable,
    ...(open.continuation.providerTurnId ? { providerTurnId: open.continuation.providerTurnId } : {})
  }
}

export function recordStartedAt(open: OpenTurnState, transcriptStartedAt?: string): string {
  if (open.continuation) return open.startedAt
  return transcriptStartedAt ?? open.startedAt
}

export function applyContinuationEvidence(
  evidence: TurnEvidence,
  open: OpenTurnState,
  ownsRows: boolean,
  captureDiff: boolean
): void {
  if (!open.continuation) return
  evidence.user = unavailable(CONTINUATION_USER_REASON)
  const missing = captureDiff
    ? open.captures.filter(({ capture }) => capture.status !== 'ready').map(({ repository }) => repository)
    : []
  if (missing.length > 0 && evidence.diff.status !== 'disabled') {
    const reason = [evidence.diff.omissionReason, `${CONTINUATION_NO_BASELINE_REASON}: ${missing.join(', ')}`]
      .filter(Boolean)
      .join('; ')
    const codes = [...evidenceReasonCodes(evidence.diff), 'continuation_no_baseline' as const]
    evidence.diff = evidence.diff.status === 'partial' && evidence.diff.value
      ? partial(evidence.diff.value, evidence.diff.source, reason, 'exact', codes)
      : unavailable(reason, evidence.diff.source, codes)
  }
  if (!ownsRows) {
    degradeEvidenceSections(
      evidence,
      'the sealed segment could not measure its transcript boundary, so this segment may repeat content it already published'
    )
  }
}

export function sealedSegment(
  open: OpenTurnState,
  recordId: string,
  completedAt: string,
  providerTurnId: string | undefined,
  publishedEvents: number | undefined
): RecorderSealedSegment {
  return {
    recordId,
    rootRecordId: open.continuation?.rootRecordId ?? recordId,
    at: completedAt,
    ...(providerTurnId ? { providerTurnId } : {}),
    ...(open.transcriptPath ? { transcriptPath: open.transcriptPath } : {}),
    ...(publishedEvents != null ? { publishedEvents } : {})
  }
}

export async function forcedIdentityWindow(
  open: OpenTurnState,
  runId: string,
  cwd: string
): Promise<{ transcript: TranscriptRead; retained: boolean }> {
  const retained = open.continuation
    ? undefined
    : await retainedWindowTranscript(open, runId, cwd).catch(() => undefined)
  return { transcript: retained ?? emptyTranscript(false), retained: !!retained }
}

export function applyForcedEvidence(
  evidence: TurnEvidence,
  forcedReason: string | undefined,
  identityUnmatched: boolean,
  unmatchedReason: string | undefined,
  retainedWindow: boolean,
  diffCapturesReady: boolean,
  forcedSealCode: ReasonCode = 'forced_seal'
): void {
  if (forcedReason) {
    degradeEvidenceSections(
      evidence,
      identityUnmatched
        ? `${forcedReason}; the transcript no longer contains this turn, so only lifecycle-hook evidence remains`
        : forcedReason
    )
    evidence.diff = unavailable(
      `${forcedReason}; the turn diff baseline spans that window and cannot be attributed to this turn`,
      evidence.diff.source,
      [forcedSealCode]
    )
  }
  if (!identityUnmatched) return
  degradeUnmatchedIdentity(evidence, unmatchedReason!, retainedWindow)
  if (diffCapturesReady) {
    evidence.diff = unavailable(
      `${unmatchedReason!}; the Git baseline may include work after the unmatched turn boundary`,
      evidence.diff.source,
      ['transcript_unmatched']
    )
  }
}

export function transcriptSourceEvents(events: TraceEvent[]): TraceEvent[] {
  return events.filter((event) => event.id.startsWith('transcript-'))
}
