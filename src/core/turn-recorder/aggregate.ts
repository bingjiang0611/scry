import { createHash } from 'node:crypto'
import { captureToolContent, isFullToolContentPolicy, sanitizeToolEvents, type ToolContentPolicy } from './tool-content.js'
import { isOverviewToolErrorEvent } from '../../shared/logical-calls.js'
import { deriveModelTiming } from '../../shared/model-timing.js'
import { providerDangerCoverage, providerUsageCoverage, type ProviderId } from '../../shared/provider.js'
import { providerUsageResultEvents } from '../../shared/result-timing.js'
import { HOOK_DELIVERY_STAGE, type TraceEvent } from '../../shared/trace.js'
import { limitTurnDiffPatchBytes } from './git.js'
import { normalizeTurnRepositoryLocation, TURN_REPOSITORY_LOCATION_LIMITS, type TurnRepositoryLocation } from '../../shared/turn-repository-location.js'
import { aggregateCallEvidence, outputSummary } from './aggregate-call-evidence.js'
import { aggregateHooks, isRecorderHook } from './aggregate-hooks.js'
import { captureOmissionReasons, joinOmissionReasons } from './aggregate-capture.js'
import { usageFrom } from './aggregate-usage.js'
import {
  USAGE_BASELINE_MISSING_REASON,
  available,
  evidenceCodeFields,
  partial,
  unavailable,
  type TurnCompaction,
  type TurnEvidence,
  type TurnModelSegment
} from '../../shared/turn-record.js'
import type { DiffOmissionCode } from '../../shared/turn-record-contracts.js'

function hash(text: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

type TurnFileStatus = 'succeeded' | 'failed' | 'rejected' | 'unknown'

const READ_ONLY_NON_MUTATING_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'glob',
  'grep',
  'grep_search',
  'find_by_name',
  'find',
  'search',
  'search_files',
  'ls',
  'list_dir',
  'list_files',
  'dir',
  'web_search',
  'websearch',
  'web_fetch',
  'webfetch',
  'fetch',
  'todo_read',
  'todoread',
  'read_resource',
  'list_resources'
])

function fileStatusOf(event: TraceEvent, result: TraceEvent | undefined): TurnFileStatus {
  if (result) {
    if (typeof result.runtimeMetadata?.denialResolution === 'string') return 'rejected'
    return result.isError ? 'failed' : 'succeeded'
  }
  if (event.isError === true) return 'failed'
  if (event.isError === false) return 'succeeded'
  return 'unknown'
}

function strongerFileStatus(left: TurnFileStatus, right: TurnFileStatus): TurnFileStatus {
  const rank: Record<TurnFileStatus, number> = { succeeded: 3, rejected: 2, failed: 1, unknown: 0 }
  return rank[right] > rank[left] ? right : left
}

export function modelSegmentsFrom(events: TraceEvent[]): TurnModelSegment[] {
  const output: TurnModelSegment[] = []
  const eventOrder = new Map(events.map((event, index) => [event, index]))
  let run: TraceEvent[] = []
  let runKey: string | undefined

  const flush = (): void => {
    if (!run.length) return
    const first = run[0]
    const kind = first.stage === 'thinking' ? 'thinking' : 'text'
    const deltas = kind === 'text'
      ? run.filter((event) => event.stage === 'text_delta').map((event) => event.text ?? '').join('')
      : ''
    const authoritativeEvent = kind === 'text'
      ? [...run].reverse().find((event) =>
          event.stage === 'text' && event.runtimeMetadata?.replacesStreamedText === true
        )
      : undefined
    const bodyEvents = kind === 'thinking'
      ? run.filter((event) => !!event.thinking)
      : authoritativeEvent
        ? [authoritativeEvent]
        : run.filter((event) => !(event.stage === 'text' && deltas && event.text === deltas) && !!event.text)
    const fullText = kind === 'thinking'
      ? bodyEvents.map((event) => event.thinking ?? '').join('')
      : bodyEvents.map((event) => event.text ?? '').join('')
    const contentRefs = bodyEvents
      .map((event) => event.modelContent?.contentRef)
      .filter((ref): ref is NonNullable<typeof ref> => !!ref)
    const hasCompleteRefs = bodyEvents.length > 0 && contentRefs.length === bodyEvents.length
    const text = hasCompleteRefs
      ? captureToolContent(fullText, { source: 'model_segment_preview', maxBytes: 32 * 1024 }).content ?? ''
      : fullText
    const providerItemId = typeof first.runtimeMetadata?.codexItemId === 'string'
      ? first.runtimeMetadata.codexItemId
      : undefined
    if (text) output.push({
      order: eventOrder.get(first) ?? 0,
      at: first.ts,
      kind,
      text,
      ...(hasCompleteRefs ? { contentRefs } : {}),
      ...(first.messageId ? { messageId: first.messageId } : {}),
      ...(providerItemId ? { providerItemId } : {}),
      ...(first.parentToolUseId ? { parentId: first.parentToolUseId } : {}),
      ...(first.agentId ? { agentId: first.agentId } : {})
    })
    run = []
    runKey = undefined
  }

  for (const event of events) {
    const isText = event.kind === 'model' && ['text', 'text_delta'].includes(event.stage) && event.text != null
    const isThinking = event.kind === 'model' && event.stage === 'thinking' && event.thinking != null
    if (!isText && !isThinking) {
      flush()
      continue
    }
    const key = JSON.stringify([
      isThinking ? 'thinking' : 'text',
      event.messageId ?? null,
      event.runtimeMetadata?.codexItemId ?? null,
      event.agentId ?? null,
      event.parentToolUseId ?? null
    ])
    if (runKey !== undefined && runKey !== key) flush()
    runKey = key
    run.push(event)
  }
  flush()
  return output
}

function patchOmissionCode(reason: string): DiffOmissionCode {
  if (reason === 'truncated') return 'patch_truncated'
  if (reason === 'budget') return 'patch_budget'
  if (reason === 'deadline') return 'patch_deadline'
  if (reason === 'policy') return 'patch_policy'
  if (reason === 'git_error') return 'patch_git_error'
  return 'patch_unavailable'
}

function policyOmissionReason(files: Array<{ path: string; change?: string }>): { reason: string; codes: DiffOmissionCode[] } {
  const untracked = files.filter((file) => file.change === 'added')
  const other = files.length - untracked.length
  const directories = new Map<string, number>()
  for (const file of untracked) {
    const segments = file.path.split('/').filter(Boolean)
    const top = segments.length > 1 ? segments[segments.length - 2] : '.'
    directories.set(top, (directories.get(top) ?? 0) + 1)
  }
  const distribution = [...directories]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 5)
    .map(([dir, count]) => `${dir} (${count})`)
    .join(', ')
  return {
    reason: [
      untracked.length > 0
        ? `${untracked.length} new untracked file(s) exceeded the manifest limit and keep only their path and line counts` +
          (distribution ? `; directories: ${distribution}` : '')
        : '',
      other > 0 ? `${other} file(s) excluded by capture.patchExcludeBasenames or capture.diffExclude` : ''
    ].filter(Boolean).join('; '),
    codes: [
      ...(untracked.length > 0 ? ['untracked_limit' as const] : []),
      ...(other > 0 ? ['patch_policy' as const] : [])
    ]
  }
}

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
  // A repository this turn changed outranks one it merely touched: with 45 repositories and a 32
  // location budget, filling slots in appearance order would drop exactly the locations that matter.
  // Entries below the budget, and unchanged entries that carry neither a value nor a fact ("not read"
  // is not evidence), keep no location at all — that is bytes and a slot returned, not a hidden state.
  const hasValue = (location: TurnRepositoryLocation): boolean =>
    !!(location.remote || location.commitBefore || location.commitAfter) ||
    location.branch !== undefined || location.branchAfter !== undefined
  const isFact = (location: TurnRepositoryLocation): boolean =>
    location.remoteStatus === 'absent' || location.remoteStatus === 'unsupported' || location.branchStatus === 'detached'
  const isNotSampled = (location: TurnRepositoryLocation): boolean =>
    location.remoteStatus === 'not_sampled' &&
    location.branchStatus === 'not_sampled' &&
    location.commitStatus === 'not_sampled' &&
    !hasValue(location)
  const notSampledIndices = new Map<number, TurnRepositoryLocation>()
  const candidates = diffSnapshots.flatMap((diff, index) => {
    const { version: _version, repositoryLocation: rawLocation, ...record } = diff
    const repositoryLocation = normalizeTurnRepositoryLocation(rawLocation)
    if (repositoryLocation && isNotSampled(repositoryLocation)) {
      notSampledIndices.set(index, repositoryLocation)
      return []
    }
    const wanted = !!record.repoRoot && !!repositoryLocation &&
      (record.files.length > 0 || hasValue(repositoryLocation) || isFact(repositoryLocation))
    return wanted ? [{ index, record, repositoryLocation: repositoryLocation! }] : []
  })
  candidates.sort((left, right) => Number(right.record.files.length > 0) - Number(left.record.files.length > 0) || left.index - right.index)
  const locatedRepositories = new Set<string>()
  const granted = new Map<number, TurnRepositoryLocation>()
  for (const { index, record, repositoryLocation } of candidates) {
    if (locatedRepositories.has(record.repoRoot!)) continue
    if (locatedRepositories.size >= TURN_REPOSITORY_LOCATION_LIMITS.repositories) break
    locatedRepositories.add(record.repoRoot!)
    granted.set(index, repositoryLocation)
  }
  const diffs = diffSnapshots.map((diff, index) => {
    const { version: _version, repositoryLocation: _raw, ...record } = diff
    const repositoryLocation = granted.get(index) ?? notSampledIndices.get(index)
    return repositoryLocation ? { ...record, repositoryLocation } : record
  })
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
