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

function eventTime(event: TraceEvent): number | null {
  const t = Date.parse(event.ts)
  return Number.isFinite(t) ? t : null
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

function reconcileHookEvidence(
  transcriptItems: TraceEvent[],
  archiveItems: TraceEvent[]
): { transcriptItems: TraceEvent[]; archiveItems: TraceEvent[] } {
  const runtime = [...archiveItems]
  const runtimeKeys = new Set(runtime.map(traceEventKey))
  const consumed = new Set<number>()
  const claimedRuntime = new Set<number>()
  for (let transcriptIndex = 0; transcriptIndex < transcriptItems.length; transcriptIndex++) {
    const evidence = transcriptItems[transcriptIndex]
    if (evidence.kind !== 'hook' || runtimeKeys.has(traceEventKey(evidence))) continue
    const evidenceTime = eventTime(evidence)
    if (evidenceTime == null) continue
    const candidates: Array<{ index: number; distance: number }> = []
    for (let runtimeIndex = 0; runtimeIndex < runtime.length; runtimeIndex++) {
      const candidate = runtime[runtimeIndex]
      if (candidate.kind !== 'hook' || claimedRuntime.has(runtimeIndex)) continue
      if (!compatibleHookStage(evidence, candidate) || !sameHookTrigger(evidence, candidate)) continue
      if (!compatibleHookOutcome(evidence, candidate)) continue
      const candidateTime = eventTime(candidate)
      if (candidateTime == null) continue
      const distance = Math.abs(candidateTime - evidenceTime)
      if (distance <= 2) candidates.push({ index: runtimeIndex, distance })
    }
    candidates.sort((a, b) => a.distance - b.distance || a.index - b.index)
    let runtimeIndex = candidates[0]?.index
    if (runtimeIndex == null && evidence.stage === 'hook_progress') {
      const contentMatches = runtime
        .map((candidate, index) => ({ candidate, index }))
        .filter(({ candidate }) => candidate.kind === 'hook' && sameHookTrigger(evidence, candidate))
        .filter(({ candidate }) => runtimeContainsHookEvidence(candidate, evidence))
      if (contentMatches.length === 1) runtimeIndex = contentMatches[0].index
    }
    if (runtimeIndex == null) continue
    runtime[runtimeIndex] = enrichRuntimeHook(runtime[runtimeIndex], evidence)
    if (evidence.stage !== 'hook_progress') claimedRuntime.add(runtimeIndex)
    consumed.add(transcriptIndex)
  }
  return {
    transcriptItems: transcriptItems.filter((_event, index) => !consumed.has(index)),
    archiveItems: runtime
  }
}

function mergeTraceItems(transcriptItems: TraceEvent[], archiveItems: TraceEvent[]): TraceEvent[] {
  if (archiveItems.length === 0) return normalizeHistoricalEvents(keepLastTurnDiff(transcriptItems))
  if (transcriptItems.length === 0) return normalizeHistoricalEvents(keepLastTurnDiff(archiveItems))

  const reconciled = reconcileHookEvidence(transcriptItems, archiveItems)
  const merged = reconciled.transcriptItems.map((event, index) => ({ event, index }))
  const seen = new Set(reconciled.transcriptItems.map(traceEventKey))
  for (const event of reconciled.archiveItems) {
    const key = traceEventKey(event)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push({ event, index: merged.length })
  }
  return normalizeHistoricalEvents(keepLastTurnDiff(merged
    .sort((a, b) => {
      const at = eventTime(a.event)
      const bt = eventTime(b.event)
      if (at != null && bt != null && at !== bt) return at - bt
      if (at != null && bt == null) return -1
      if (at == null && bt != null) return 1
      return a.index - b.index
    })
    .map((entry) => entry.event)))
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
