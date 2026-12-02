import { evidenceReasonCodes, partial, type AgentTurnRecord, type TurnEvidence } from '../../shared/turn-record.js'
import type { TranscriptRead } from './recorder-contracts.js'
import type { RecorderOpenTurnState } from './runtime-state.js'

export function captureRecordMetadata(
  capture: RecorderOpenTurnState['capture']
): { capture?: AgentTurnRecord['capture'] } {
  if (!capture) return {}
  return {
    capture: {
      protocol: capture.protocol,
      captureId: capture.captureId,
      source: capture.source,
      task: capture.task,
      ...(capture.client ? { client: capture.client } : {})
    }
  }
}

export function maxBaselineCompletedMs(open: RecorderOpenTurnState | undefined): number | undefined {
  if (!open?.captures.length) return undefined
  let latest: number | undefined
  for (const item of open.captures) {
    const raw = item.capture.baselineCompletedAt
    if (!raw) return undefined
    const ms = Date.parse(raw)
    if (!Number.isFinite(ms)) return undefined
    if (latest === undefined || ms > latest) latest = ms
  }
  return latest
}

function firstCaptureBaselineProven(
  open: RecorderOpenTurnState | undefined,
  transcript: TranscriptRead | undefined,
  baselineCompletedMs: number | undefined
): boolean {
  if (!open || !transcript || baselineCompletedMs === undefined) return false
  if (open.openingEvent !== 'UserPromptSubmit') return false
  if (transcript.isFirstSessionTurn !== true) return false
  if (!transcript.observed || transcript.identityMatched === false || transcript.complete !== true) return false
  const toolTimestamps = transcript.nativeToolTimestamps
  if (!toolTimestamps || toolTimestamps.missingTimestampCalls > 0) return false
  if (toolTimestamps.totalCalls === 0) return true
  const earliestMs = toolTimestamps.earliestCallAt ? Date.parse(toolTimestamps.earliestCallAt) : NaN
  return Number.isFinite(earliestMs) && earliestMs >= baselineCompletedMs
}

export function applyCaptureBaselineCaveat(
  evidence: TurnEvidence,
  capture: RecorderOpenTurnState['capture'],
  startedAt?: string,
  proof?: { open: RecorderOpenTurnState; transcript: TranscriptRead }
): void {
  const diffs = evidence.diff.value
  if (evidence.diff.status !== 'available' || !diffs || diffs.length === 0) return
  const baselineCompletedMs = maxBaselineCompletedMs(proof?.open)
  if (capture?.baselineAt) {
    if (firstCaptureBaselineProven(proof?.open, proof?.transcript, baselineCompletedMs)) return
    const startedMs = startedAt ? Date.parse(startedAt) : NaN
    const baselineMs = Date.parse(capture.baselineAt)
    const lagMs = Number.isFinite(startedMs) && Number.isFinite(baselineMs) && baselineMs > startedMs
      ? baselineMs - startedMs
      : undefined
    const discovery = evidence.diff.discovery
    evidence.diff = partial(
      diffs,
      evidence.diff.source,
      'session capture started mid-turn: the Git baseline was taken when this capture was applied, so changes this turn made before it are not in this snapshot' +
        (lagMs != null ? ` (baseline ${lagMs} ms after the prompt)` : ''),
      'exact',
      ['baseline_after_turn_start']
    )
    if (discovery) evidence.diff.discovery = discovery
    return
  }
  const emptyCapturedDiff = diffs.every(diff => diff.status === 'captured' && diff.files.length === 0)
  if (!emptyCapturedDiff || baselineCompletedMs === undefined) return
  const earliestAt = proof?.transcript.nativeToolTimestamps?.earliestCallAt
  const earliestMs = earliestAt ? Date.parse(earliestAt) : NaN
  if (!Number.isFinite(earliestMs) || earliestMs >= baselineCompletedMs) return
  const lagMs = Math.round(baselineCompletedMs - earliestMs)
  const discovery = evidence.diff.discovery
  evidence.diff = partial(
    diffs,
    evidence.diff.source,
    `the earliest host-timestamped tool call preceded Git baseline completion by ${lagMs} ms, so an empty diff cannot prove no changes occurred`,
    'exact',
    ['baseline_after_turn_start']
  )
  if (discovery) evidence.diff.discovery = discovery
}

export function applyDiffExcludeEvidence(evidence: TurnEvidence): void {
  const diffs = evidence.diff.value
  if (!diffs?.length) return
  if (evidence.diff.status !== 'available' && evidence.diff.status !== 'partial') return
  const excluded = diffs.filter((diff) => diff.diffExclude)
  if (excluded.length === 0) return
  const files = excluded.reduce((total, diff) => total + (diff.diffExclude?.files ?? 0), 0)
  const paths = [...new Set(excluded.flatMap((diff) => diff.diffExclude?.paths ?? []))].sort()
  const note = `${files} file(s) were left out of this diff by the integrator's excluded path(s): ${paths.join(', ')}`
  const previous = evidence.diff.status === 'partial' ? evidence.diff.omissionReason : undefined
  const discovery = evidence.diff.discovery
  evidence.diff = partial(
    diffs,
    evidence.diff.source,
    previous ? `${previous}; ${note}` : note,
    evidence.diff.quality ?? 'exact',
    [...evidenceReasonCodes(evidence.diff), 'diff_exclude']
  )
  if (discovery) evidence.diff.discovery = discovery
}
