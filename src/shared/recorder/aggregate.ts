import {
  USAGE_BASELINE_MISSING_REASON,
  available,
  evidenceCodeFields,
  partial,
  unavailable,
  type TurnCompaction,
  type TurnEvidence,
} from '../turn-record.js'
import { isOverviewToolErrorEvent } from '../logical-calls.js'
import { deriveModelTiming } from '../model-timing.js'
import { providerDangerCoverage, providerUsageCoverage, type ProviderId } from '../provider.js'
import { providerUsageResultEvents } from '../result-timing.js'
import { HOOK_DELIVERY_STAGE, type TraceEvent } from '../trace.js'
import { limitTurnDiffPatchBytes } from './git.js'
import { withTurnDiffRepositoryLocations } from './aggregate-repository-locations.js'
import { aggregateCallEvidence, outputSummary } from './aggregate-call-evidence.js'
import { aggregateHooks, isRecorderHook } from './aggregate-hooks.js'
import { captureOmissionReasons, joinOmissionReasons } from './aggregate-capture.js'
import { usageFrom } from './aggregate-usage.js'
import { isFullToolContentPolicy, sanitizeToolEvents, type ToolContentPolicy } from './tool-content.js'
import {
  READ_ONLY_NON_MUTATING_TOOLS,
  fileStatusOf,
  hash,
  modelSegmentsFrom,
  patchOmissionCode,
  policyOmissionReason,
  strongerFileStatus,
  type TurnFileStatus
} from './aggregate-file-evidence.js'
export function aggregateTurnEvidence(args: {
  provider?: ProviderId
  userText?: string
  events: TraceEvent[]
  source?: string
  toolContentPolicy?: ToolContentPolicy
  observable?: {
    assistant?: boolean
    tools?: boolean
    skills?: boolean
    mcps?: boolean
    hooks?: boolean
    usage?: boolean
    files?: boolean
    errors?: boolean
    diff?: boolean
    interventions?: boolean
  }
}): TurnEvidence {
  const source = args.source ?? 'trace_events'
  if (isFullToolContentPolicy(args.toolContentPolicy)) {
    args = { ...args, events: sanitizeToolEvents(args.events, args.toolContentPolicy, source) }
  }
  const providerEvent = args.events.find((event) => event.providerId || event.runtimeProvider)
  const dangerCoverage = providerDangerCoverage(args.provider ?? providerEvent?.providerId, providerEvent?.runtimeProvider)
  const usageCoverage = providerUsageCoverage(args.provider ?? providerEvent?.providerId, providerEvent?.runtimeProvider)
  const observable = {
    assistant: true,
    tools: true,
    skills: true,
    mcps: true,
    hooks: true,
    usage: true,
    files: true,
    errors: true,
    diff: true,
    interventions: false,
    ...args.observable
  }
  const resultById = new Map<string, TraceEvent>()
  const eventOrder = new Map(args.events.map((event, index) => [event, index]))
  for (const event of args.events) {
    if (event.stage === 'tool_result' && event.toolUseId) resultById.set(event.toolUseId, event)
  }

  const { starts, tools, skills, mcps, omittedCallSections } = aggregateCallEvidence(
    args.events,
    resultById,
    eventOrder,
    args.toolContentPolicy
  )
  const hooks = aggregateHooks(args.events, eventOrder)
  const hookRunsObserved = args.events.some((event) =>
    event.kind === 'hook' && event.stage !== HOOK_DELIVERY_STAGE && !isRecorderHook(event)
  )
  const hookRunTotal = hooks.reduce((sum, hook) => sum + (hook.runs ?? 1), 0)
  const hookRunOutcomeUnknown = hooks.reduce(
    (sum, hook) => sum + (hook.status === 'unknown' ? hook.runs ?? 1 : 0),
    0
  )
  const modelSegments = modelSegmentsFrom(args.events)
  const assistantSegments = modelSegments.filter((segment) => segment.kind === 'text' && !segment.agentId && !segment.parentId)
  const assistantText = assistantSegments.map((segment) => segment.text).join('')
  const assistantContentRefs = assistantSegments.flatMap((segment) => segment.contentRefs ?? [])
  const fileMap = new Map<string, { path: string; operation: 'read' | 'write' | 'edit'; status: TurnFileStatus }>()
  for (const event of args.events) {
    if (event.stage === 'tool_result' || !event.filePath || !event.fileOp) continue
    const result = event.toolUseId ? resultById.get(event.toolUseId) : undefined
    const status = fileStatusOf(event, result)
    const key = `${event.filePath}\u0000${event.fileOp}`
    const previous = fileMap.get(key)
    fileMap.set(key, {
      path: event.filePath,
      operation: event.fileOp,
      status: previous ? strongerFileStatus(previous.status, status) : status
    })
  }
  const diffSnapshots = limitTurnDiffPatchBytes(args.events.flatMap((event) => event.turnDiff ? [event.turnDiff] : []))
  const diffs = withTurnDiffRepositoryLocations(diffSnapshots)
  const capturedDiffs = diffs.filter((diff) => diff.status === 'captured')
  const incompletePatchReasons = new Set(diffs.flatMap((diff) => diff.files.flatMap((file) =>
    file.patchStatus === 'truncated' && !file.patchContent?.contentRef
      ? ['truncated']
      : file.patchStatus === 'unavailable'
        ? [file.patchReason ?? 'unknown']
        : []
  )))
  const policyOmitted = diffs.flatMap((diff) => diff.files.filter((file) =>
    file.patchStatus === 'unavailable' && file.patchReason === 'policy'))
  const policy = policyOmitted.length === 0 ? undefined : policyOmissionReason(policyOmitted)
  const policyReason = policy?.reason
  const lateWriteBaseline = diffs.some(diff => diff.reason === 'baseline_after_write')
  const worktreeBaselineReasons = new Set(diffs.flatMap((diff) => diff.baselineReason ? [diff.baselineReason] : []))
  const dangers = starts.flatMap((event) =>
    event.danger ? [{ ...event.danger, tool: event.tool, toolUseId: event.toolUseId }] : []
  )
  const errors = args.events.flatMap((event) =>
    (isOverviewToolErrorEvent(event) || (event.kind === 'harness' && event.stage === 'task_error' && event.isError === true))
      ? [{ message: outputSummary(event.output ?? event.text) ?? `${event.tool ?? event.stage} failed`, source: event.stage, toolUseId: event.toolUseId }]
      : []
  )
  const usageBaselineMissing = args.events.some((event) =>
    event.kind === 'harness' && event.stage === 'usage_baseline_missing'
  )
  const usage = usageFrom(args.events)
  const modelTiming = deriveModelTiming(args.events)
  const errorCaptureReason = joinOmissionReasons(captureOmissionReasons(args.events, ['error']))
  const assistantCaptureReason = joinOmissionReasons(captureOmissionReasons(args.events, ['assistant_response']))
  const callCaptureReason = joinOmissionReasons(captureOmissionReasons(args.events, ['tool_input', 'tool_response']))
  const modelSegmentCaptureReason = joinOmissionReasons(captureOmissionReasons(args.events, ['assistant_response', 'model_segments']))
  const interventions = args.events.flatMap((event) => event.intervention ? [event.intervention] : [])
  const interventionGaps = [
    ...new Set(args.events
      .map((event) => typeof event.runtimeMetadata?.interventionGap === 'string'
        ? event.runtimeMetadata.interventionGap as string
        : undefined)
      .filter((reason): reason is string => !!reason)),
    ...args.events
      .filter((event) => event.stage !== 'tool_result' && event.tool === 'AskUserQuestion' && !!event.toolUseId && !resultById.has(event.toolUseId))
      .map((event) => `a question (tool use ${event.toolUseId}) was never closed: neither an answer nor a cancellation was observed`)
  ]
  const compactions: TurnCompaction[] = args.events.flatMap((event) => {
    if (event.kind !== 'harness' || event.stage !== 'context_compaction') return []
    return [{
      eventId: event.id,
      at: event.ts,
      ...(event.compaction?.trigger ? { trigger: event.compaction.trigger } : {}),
      ...(event.compaction?.preTokens != null ? { preTokens: event.compaction.preTokens } : {}),
      ...(event.compaction?.postTokens != null ? { postTokens: event.compaction.postTokens } : {}),
      ...(event.durationMs != null ? { durationMs: event.durationMs } : {}),
      ...(event.agentId ? { agentId: event.agentId } : {})
    }]
  })

  const steerById = new Map<string, NonNullable<TraceEvent['steer']>>()
  for (const event of args.events) {
    if (event.kind === 'human' && event.stage === 'steer' && event.steer) steerById.set(event.steer.messageId, event.steer)
  }
  const steers = [...steerById.values()].map(({ attachments, ...steer }) => ({
    ...steer,
    attachments: attachments.map(attachment => {
      const bytes = Buffer.from(attachment.dataBase64, 'base64')
      return { name: attachment.name, mimeType: attachment.mimeType, size: bytes.byteLength, sha256: hash(bytes) }
    })
  }))

  return {
    user: args.userText != null
      ? available({ text: args.userText, textHash: hash(args.userText), ...(steers.length > 0 ? { steers } : {}) }, [source])
      : unavailable('top-level user prompt was not observable', [source]),
    assistant: !observable.assistant
      ? unavailable('provider does not expose assistant text to lifecycle hooks', [source])
      : assistantText
        ? assistantCaptureReason
          ? partial({
              text: assistantText,
              textHash: hash(assistantText),
              ...(assistantContentRefs.length > 0 ? { contentRefs: assistantContentRefs } : {})
            }, [source], assistantCaptureReason, 'exact')
          : available({
              text: assistantText,
              textHash: hash(assistantText),
              ...(assistantContentRefs.length > 0 ? { contentRefs: assistantContentRefs } : {})
            }, [source])
        : partial({}, [source], assistantCaptureReason ?? 'assistant text was not present in captured events'),
    modelSegments: !observable.assistant
      ? unavailable('provider does not expose model output to lifecycle hooks', [source])
      : modelSegmentCaptureReason
        ? partial(modelSegments, [source], modelSegmentCaptureReason, 'exact')
        : available(modelSegments, [source]),
    tools: !observable.tools
      ? unavailable('provider tool events were not observable', [source])
      : omittedCallSections.has('tools') || (!!callCaptureReason && tools.length > 0)
        ? partial(tools, [source], joinOmissionReasons([
            omittedCallSections.has('tools') ? (isFullToolContentPolicy(args.toolContentPolicy) ? 'one or more tool call contents are missing, partial or limited; inspect content provenance' : 'one or more tool call payloads were omitted by the record byte budget') : undefined,
            callCaptureReason
          ])!, 'exact')
        : available(tools, [source]),
    skills: !observable.skills
      ? unavailable('provider skill events were not observable', [source])
      : omittedCallSections.has('skills') || (!!callCaptureReason && skills.length > 0)
        ? partial(skills, [source], joinOmissionReasons([
            omittedCallSections.has('skills') ? (isFullToolContentPolicy(args.toolContentPolicy) ? 'one or more skill call contents are missing, partial or limited; inspect content provenance' : 'one or more skill call payloads were omitted by the record byte budget') : undefined,
            callCaptureReason
          ])!, 'exact')
        : available(skills, [source]),
    mcps: !observable.mcps
      ? unavailable('provider MCP events were not observable', [source])
      : omittedCallSections.has('mcps') || (!!callCaptureReason && mcps.length > 0)
        ? partial(mcps, [source], joinOmissionReasons([
            omittedCallSections.has('mcps') ? (isFullToolContentPolicy(args.toolContentPolicy) ? 'one or more MCP call contents are missing, partial or limited; inspect content provenance' : 'one or more MCP call payloads were omitted by the record byte budget') : undefined,
            callCaptureReason
          ])!, 'exact')
        : available(mcps, [source]),
    hooks: !observable.hooks
      ? unavailable('provider hook runtime events were not observable', [source])
      : hooks.length > 0 && !hookRunsObserved
        ? partial(
            hooks,
            [source],
            'provider only delivered hook lifecycle events; per-hook command, outcome and exit code were not observable',
            'inferred'
          )
        : hookRunOutcomeUnknown > 0
          ? partial(
              hooks,
              [source],
              `${hookRunOutcomeUnknown} of ${hookRunTotal} hook runs have no observed outcome; ` +
                'a zero failure count over this section is not proof that every hook succeeded',
              'inferred'
            )
          : available(hooks, [source]),
    usage: usageBaselineMissing && !usage
      ? unavailable(USAGE_BASELINE_MISSING_REASON, [source], ['usage_baseline_missing'])
      : !observable.usage
        ? usageCoverage === 'unsupported'
          ? unavailable('provider does not expose usage', [source], ['provider_unsupported'])
          : unavailable('provider usage was not observable', [source], ['usage_unavailable'])
        : usage
          ? usage.credits || providerUsageResultEvents(args.events).some((event) => event.runtimeMetadata?.usageComplete === false)
            ? partial(usage, [source], 'one or more usage counters have partial coverage; inspect credits and context provenance', usage.contextTokens != null ? usage.contextUsageQuality ?? 'inferred' : 'exact')
            : available(usage, [source], usage.contextTokens != null ? usage.contextUsageQuality ?? 'inferred' : 'exact')
          : usageCoverage === 'unsupported'
            ? unavailable('provider does not expose usage', [source], ['provider_unsupported'])
            : unavailable('no authoritative usage event was captured', [source], ['usage_unavailable']),
    compactions: available(compactions, [source]),
    ...(modelTiming
      ? {
          modelTiming:
            modelTiming.status === 'unavailable'
              ? { ...unavailable(modelTiming.omissionReason ?? 'model timing was unavailable', [source]), value: modelTiming.value }
              : modelTiming.status === 'available' && !modelSegmentCaptureReason
                ? available(modelTiming.value, [source], modelTiming.quality)
                : partial(
                  modelTiming.value,
                  [source],
                  joinOmissionReasons([
                    modelTiming.status === 'partial' ? modelTiming.omissionReason ?? 'model timing coverage was incomplete' : undefined,
                    modelSegmentCaptureReason
                  ]) ?? 'model timing coverage was incomplete',
                  modelTiming.quality
                )
        }
      : {}),
    files: observable.files || (observable.tools && starts.every((event) => {
      if (event.isMcp || event.kind !== 'tool') return false
      if (event.fileOp === 'read') return true
      const name = (event.tool ?? event.name ?? '').toLowerCase()
      return READ_ONLY_NON_MUTATING_TOOLS.has(name)
    }))
      ? available([...fileMap.values()], [source])
      : unavailable('provider file events were not observable', [source]),
    diff: !observable.diff
      ? unavailable('turn diff capture was disabled or unavailable', [source], ['diff_disabled'])
      : diffs.length === 0
        ? unavailable('turn diff snapshot was not captured', [source], ['snapshot_not_captured'])
        : capturedDiffs.length === diffs.length && incompletePatchReasons.size === 0
          ? available(diffs, [source])
        : capturedDiffs.length > 0
            ? partial(
                diffs,
                [source],
                capturedDiffs.length < diffs.length
                  ? lateWriteBaseline
                    ? 'one or more repository baselines were taken after a write targeting that repository had started'
                    : worktreeBaselineReasons.size > 0
                    ? `one or more repository snapshots were unavailable: new worktree baselines were untrustworthy (${[...worktreeBaselineReasons].join(', ')})`
                    : 'one or more repository snapshots were unavailable'
                  : `one or more file patches were omitted or truncated: ${[...incompletePatchReasons].join(', ')}` +
                    (policyReason ? `; ${policyReason}` : ''),
                'exact',
                capturedDiffs.length < diffs.length
                  ? lateWriteBaseline
                    ? ['baseline_after_turn_start', 'snapshot_unavailable']
                    : ['snapshot_unavailable']
                  : [
                      ...[...incompletePatchReasons].map(patchOmissionCode),
                      ...(policy?.codes ?? [])
                    ]
              )
            : {
                status: 'unavailable',
                quality: 'unavailable',
                source: [source],
                value: diffs,
                omissionReason: lateWriteBaseline
                  ? 'no repository snapshot was captured; a repository baseline was taken after a write targeting it had started'
                  : diffs.every(diff => diff.reason === 'not_git')
                    ? 'workspace is not a Git repository'
                    : 'no repository snapshot was captured',
                ...evidenceCodeFields(
                  lateWriteBaseline
                    ? ['baseline_after_turn_start', 'snapshot_unavailable']
                    : diffs.every(diff => diff.reason === 'not_git')
                      ? ['not_git']
                      : ['snapshot_unavailable']
                )
              },
    dangerousOperations: !observable.tools
      ? unavailable('tool evidence was unavailable', [source])
      : dangerCoverage === 'unsupported'
        ? unavailable('danger classification is unsupported for this Provider', [source])
        : available(dangers, [source]),
    errors: !observable.errors
      ? unavailable('provider error events were not observable', [source])
      : errorCaptureReason ? partial(errors, [source], errorCaptureReason, 'exact') : available(errors, [source]),
    interventions: !observable.interventions
      ? unavailable('provider user-input events were not observable', [source])
      : interventionGaps.length > 0
        ? partial(interventions, [source], interventionGaps.join('; '), 'exact')
        : available(interventions, [source])
  }
}
