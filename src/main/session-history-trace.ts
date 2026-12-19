import { fileOpOf, mcpCallsForEvent, mcpPayloadFailed, type TraceEvent } from '../shared/trace'
import type { LoadedSessionTurn } from '../shared/session-history'
import { sanitizeToolEvents } from '../shared/turn-capture/tool-content'

function traceEventKey(event: TraceEvent): string {
  if (event.kind === 'harness' && event.stage === 'turn_diff') return `turn_diff:${event.runId}`
  if (event.kind === 'harness' && event.stage === 'session_diff') return `session_diff:${event.runId}`
  if (event.toolUseId) return `tool:${event.kind}:${event.stage}:${event.toolUseId}`
  if (event.messageId) return `message:${event.kind}:${event.stage}:${event.messageId}`
  if (event.kind === 'hook' && event.hookId) {
    const progress = event.stage === 'hook_progress' ? `:${event.text ?? event.output ?? ''}` : ''
    return `hook:${event.stage}:${event.hookId}${progress}`
  }
  if (event.kind === 'model') return `model:${event.stage}:${event.text ?? event.thinking ?? ''}`
  // 一个 run 可包含多个正常 continuation result；只按 runId 去重会静默丢掉后续 timing/usage。
  if (event.kind === 'harness' && event.stage === 'result') return `result:${event.runId}:${event.id}`
  return `event:${event.kind}:${event.stage}:${event.tool ?? ''}:${event.name ?? ''}:${event.text ?? event.output ?? ''}`
}

export function keepLastTurnDiff(items: TraceEvent[]): TraceEvent[] {
  const isDiff = (event: TraceEvent): boolean =>
    event.kind === 'harness' && (event.stage === 'turn_diff' || event.stage === 'session_diff')
  const last = new Map<string, number>()
  items.forEach((event, index) => {
    if (isDiff(event)) last.set(`${event.stage}:${event.runId}`, index)
  })
  return items.filter(
    (event, index) => !isDiff(event) || last.get(`${event.stage}:${event.runId}`) === index
  )
}

function normalizeHistoricalMcpResults(items: TraceEvent[]): TraceEvent[] {
  const toolUseById = new Map<string, TraceEvent>()
  return items.map((event) => {
    if (event.toolUseId && event.stage !== 'tool_result') toolUseById.set(event.toolUseId, event)
    if (event.stage !== 'tool_result' || !event.toolUseId) return event
    const toolUse = toolUseById.get(event.toolUseId)
    if (!toolUse?.isMcp && !event.isMcp) return event
    const source = toolUse ?? event
    const mcpCalls = mcpCallsForEvent(source)
    const first = mcpCalls[0]
    return {
      ...event,
      isMcp: true,
      mcpServer: source.mcpServer ?? first?.server ?? event.mcpServer,
      mcpAction: source.mcpAction ?? first?.action ?? event.mcpAction,
      mcpTool: source.mcpTool ?? first?.tool ?? event.mcpTool,
      ...(mcpCalls.length > 0 ? { mcpCalls } : {}),
      isError: event.isError === true || mcpPayloadFailed(event.output ?? event.text)
    }
  })
}

const HISTORICAL_TOOL_CONTENT_POLICY = {
  toolOutput: 'full' as const,
  toolContentFieldBytes: 8 * 1024,
  toolContentTurnBytes: 128 * 1024
}

export function normalizeHistoricalEvents(items: TraceEvent[]): TraceEvent[] {
  // Provider transcripts and older trace archives predate content refs and may contain the
  // complete tool body. Bound only the in-memory history projection; archive bytes are never
  // rewritten, and a persisted contentRef remains available to the pager.
  const bounded = sanitizeToolEvents(items, HISTORICAL_TOOL_CONTENT_POLICY, 'history_projection')
  return normalizeHistoricalMcpResults(bounded.map((event) => {
    if ((event.fileOp && event.filePath) || !event.tool || event.stage === 'tool_result') return event
    const input = event.input && typeof event.input === 'object' && !Array.isArray(event.input)
      ? event.input as Record<string, unknown>
      : undefined
    const file = fileOpOf(event.tool, input)
    return file.fileOp && file.filePath ? { ...event, ...file } : event
  }))
}

function sameHookTrigger(a: TraceEvent, b: TraceEvent): boolean {
  if (a.hookName && b.hookName && a.hookName === b.hookName) return true
  if (a.hookEvent && b.hookEvent && a.hookEvent === b.hookEvent) {
    return a.hookName === a.hookEvent || b.hookName === b.hookEvent
  }
  return false
}

function compatibleHookStage(evidence: TraceEvent, runtime: TraceEvent): boolean {
  if (evidence.stage === 'hook_progress') return runtime.stage === 'hook_progress' || runtime.stage === 'hook_response'
  return evidence.stage === runtime.stage
}

function compatibleHookOutcome(evidence: TraceEvent, runtime: TraceEvent): boolean {
  return !evidence.hookOutcome || !runtime.hookOutcome || evidence.hookOutcome === runtime.hookOutcome
}

function hookEvidenceText(event: TraceEvent): string | undefined {
  return event.text?.trim() || event.output?.trim() || undefined
}

function nestedStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(nestedStrings)
  if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>).flatMap(nestedStrings)
  return []
}

function textVariants(value: string): string[] {
  try {
    return [value, ...nestedStrings(JSON.parse(value))]
  } catch {
    return [value]
  }
}

function runtimeContainsHookEvidence(runtime: TraceEvent, evidence: TraceEvent): boolean {
  const expected = hookEvidenceText(evidence)
  if (!expected) return false
  const input = runtime.input as Record<string, unknown> | undefined
  return [runtime.text, runtime.output, input?.stdout, input?.stderr, input?.content]
    .filter((value): value is string => typeof value === 'string')
    .flatMap(textVariants)
    .some((value) => value.includes(expected))
}

function enrichRuntimeHook(runtime: TraceEvent, evidence: TraceEvent): TraceEvent {
  const runtimeInput = (runtime.input as Record<string, unknown> | undefined) ?? {}
  const evidenceInput = (evidence.input as Record<string, unknown> | undefined) ?? {}
  return {
    ...runtime,
    hookCommand: evidence.hookCommand ?? runtime.hookCommand,
    text: evidence.text ?? runtime.text,
    output: evidence.output ?? runtime.output,
    durationMs: evidence.durationMs ?? runtime.durationMs,
    input: { ...runtimeInput, ...evidenceInput, hookId: runtime.hookId },
    isError: runtime.isError ?? evidence.isError
  }
}

interface TimedEvent {
  event: TraceEvent
  time: number | null
  index: number
}

function timedEvent(event: TraceEvent, index: number): TimedEvent {
  const time = Date.parse(event.ts)
  return { event, time: Number.isFinite(time) ? time : null, index }
}

function indexRuntimeHooks(runtime: TimedEvent[]): Map<number, Set<TimedEvent>> {
  const byTime = new Map<number, Set<TimedEvent>>()
  for (const entry of runtime) {
    if (entry.event.kind !== 'hook' || entry.time == null) continue
    const bucket = byTime.get(entry.time)
    if (bucket) bucket.add(entry)
    else byTime.set(entry.time, new Set([entry]))
  }
  return byTime
}

function nearestRuntimeHook(
  byTime: Map<number, Set<TimedEvent>>, evidence: TraceEvent, time: number
): TimedEvent | undefined {
  for (let distance = 0; distance <= 2; distance++) {
    let nearest: TimedEvent | undefined
    // Equal distances on either side of the timestamp are resolved by original archive order.
    for (const at of distance === 0 ? [time] : [time - distance, time + distance]) {
      const bucket = byTime.get(at)
      if (!bucket) continue
      for (const entry of bucket) {
        const candidate = entry.event
        if (!compatibleHookStage(evidence, candidate) || !sameHookTrigger(evidence, candidate)) continue
        if (!compatibleHookOutcome(evidence, candidate)) continue
        if (!nearest || entry.index < nearest.index) nearest = entry
        break
      }
    }
    if (nearest) return nearest
  }
}

function uniqueProgressMatch(runtime: TimedEvent[], evidence: TraceEvent): TimedEvent | undefined {
  let match: TimedEvent | undefined
  for (const entry of runtime) {
    if (entry.event.kind !== 'hook' || !sameHookTrigger(evidence, entry.event)) continue
    if (!runtimeContainsHookEvidence(entry.event, evidence)) continue
    if (match) return undefined
    match = entry
  }
  return match
}

function reconcileHookEvidence(transcript: TimedEvent[], runtime: TimedEvent[]): TimedEvent[] {
  if (!transcript.some(({ event }) => event.kind === 'hook')) return transcript
  const runtimeKeys = new Set(runtime.map(({ event }) => traceEventKey(event)))
  let byTime: Map<number, Set<TimedEvent>> | undefined
  return transcript.filter(({ event: evidence, time }) => {
    if (evidence.kind !== 'hook' || time == null || runtimeKeys.has(traceEventKey(evidence))) return true
    byTime ??= indexRuntimeHooks(runtime)
    const progress = evidence.stage === 'hook_progress'
    const match = nearestRuntimeHook(byTime, evidence, time) ??
      (progress ? uniqueProgressMatch(runtime, evidence) : undefined)
    if (!match) return true
    if (!progress && match.time != null) byTime.get(match.time)?.delete(match)
    match.event = enrichRuntimeHook(match.event, evidence)
    return false
  })
}

function mergeTraceItems(transcriptItems: TraceEvent[], archiveItems: TraceEvent[]): TraceEvent[] {
  if (archiveItems.length === 0) return normalizeHistoricalEvents(keepLastTurnDiff(transcriptItems))
  if (transcriptItems.length === 0) return normalizeHistoricalEvents(keepLastTurnDiff(archiveItems))

  const runtime = archiveItems.map(timedEvent)
  const merged = reconcileHookEvidence(transcriptItems.map(timedEvent), runtime)
  const seen = new Set(merged.map(({ event }) => traceEventKey(event)))
  for (const entry of runtime) {
    const key = traceEventKey(entry.event)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(entry)
  }
  merged.sort((a, b) => (a.time ?? Number.MAX_SAFE_INTEGER) - (b.time ?? Number.MAX_SAFE_INTEGER))
  return normalizeHistoricalEvents(keepLastTurnDiff(merged.map(({ event }) => event)))
}

export function mergeTurnWithArchive(transcriptTurn: LoadedSessionTurn, archiveTurn: LoadedSessionTurn): LoadedSessionTurn {
  const archiveHasCanonicalUsage = archiveTurn.items.some(
    (event) =>
      event.kind === 'harness' &&
      event.stage === 'result' &&
      event.text !== 'transcript assistant usage' &&
      [event.tokensIn, event.tokensOut, event.cacheReadTokens, event.cacheCreationTokens].some((value) => value != null)
  )
  const transcriptItems = archiveHasCanonicalUsage
    ? transcriptTurn.items.filter(
        (event) => !(event.kind === 'harness' && event.stage === 'result' && event.text === 'transcript assistant usage')
      )
    : transcriptTurn.items
  return {
    runId: archiveTurn.runId,
    ...(archiveTurn.providerId ?? transcriptTurn.providerId
      ? { providerId: archiveTurn.providerId ?? transcriptTurn.providerId }
      : {}),
    providerTurnId: archiveTurn.providerTurnId ?? transcriptTurn.providerTurnId,
    forkTurnId: archiveTurn.forkTurnId ?? transcriptTurn.forkTurnId ?? archiveTurn.providerTurnId ?? transcriptTurn.providerTurnId,
    userText: transcriptTurn.userText,
    attachments: archiveTurn.attachments?.length ? archiveTurn.attachments : transcriptTurn.attachments,
    items: mergeTraceItems(transcriptItems, archiveTurn.items),
    done: archiveTurn.done,
    error: archiveTurn.error,
    errorHint: archiveTurn.errorHint
  }
}
