import { type TraceEvent, classifyTool, fileOpOf, toolInvocation } from '../../shared/trace.js'
import { type CodexRolloutIdentity, type NativeToolTimestampSummary, type ParsedTranscriptTurn, explicitTimestampOf, stringAt, nestedRecord, timestampOf, epochSecondsAt, terminalStatus, inferredSkillEvents, summarize } from './recorder-contracts.js'
import { classifyDanger } from '../../main/danger.js'
import { stableHash } from './store.js'
import { appendCodexPatchResult, finalizeCodexTurns, callInput, codexHookEvent, indexedToolOutputs, normalizedCodexCalls, outputFailed, outputText, rejectedBeforeExecution, runningCellId, textContent } from './recorder-codex-calls.js'
import { flushCodexUserInputs, recordCodexUserInput, type CodexUserInputState } from './recorder-codex-user-input.js'
import { CodexUsageDeltaFilter } from '../../shared/usage-dedupe.js'
import { codexIdentityFromSessionMeta, recordCodexItemCompleted, recordCodexSubAgentActivity } from './recorder-codex-rollout-children.js'
import { attachCodexCompactions, codexCompactionMarker, type CodexCompactionMarker } from './recorder-codex-compaction.js'
import { codexBaselineFromLastFrame, codexTurnUsageDelta, codexUsageCounters, type CodexUsageBaseline } from './recorder-codex-usage.js'

export function parseCodexRollout(
  content: string,
  runId: string,
  sessionIdentity?: CodexRolloutIdentity,
  usageBaseline?: CodexUsageBaseline
): { recognized: boolean; turns: ParsedTranscriptTurn[]; identity: CodexRolloutIdentity } {
  const turns: ParsedTranscriptTurn[] = []
  let identity: CodexRolloutIdentity = sessionIdentity ?? { isSubagent: false }
  let identitySeen = !!sessionIdentity?.sessionId
  let current: ParsedTranscriptTurn | undefined
  let sawCodexLine = false
  type UsageCounters = Required<Pick<TraceEvent, 'tokensIn' | 'tokensOut' | 'cacheReadTokens' | 'cacheCreationTokens' | 'reasoningTokens'>>
  const emptyUsage = (): UsageCounters => ({
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0
  })
  let cumulativeUsage: UsageCounters = usageBaseline ? { ...usageBaseline } : emptyUsage()
  let turnUsageBaseline: UsageCounters = usageBaseline ? { ...usageBaseline } : emptyUsage()
  // "No baseline" and "the session started at zero" are different facts that used to collapse into
  // one empty counter. Only a real cumulative frame, or a proof derived from one, may claim this
  // turn's usage; otherwise the turn is reported as unknown instead of counting the session total.
  let turnBaselineProven = usageBaseline !== undefined
  let sawCumulativeFrame = usageBaseline !== undefined
  let latestTurnCumulative: UsageCounters | undefined
  let usage: Required<Pick<TraceEvent, 'tokensIn' | 'tokensOut' | 'cacheReadTokens' | 'cacheCreationTokens' | 'reasoningTokens'>> = {
    tokensIn: 0,
    tokensOut: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0
  }
  let usageObserved = false
  let usageFinished = false
  let usageTerminalAt: string | undefined
  let lastUsageFilter = new CodexUsageDeltaFilter()
  let turnModels = new Set<string>()
  let contextWindow: number | undefined
  let lastRequestInputTokens: number | undefined
  let lastAssistant: string | undefined
  let logicalIdsByOuterCall = new Map<string, string[]>()
  let toolById = new Map<string, string>()
  let toolNativeTimestampById = new Map<string, string | null>()
  let completedToolOutputs = new Set<string>()

  const syncNativeToolTimestamps = (): void => {
    if (!current) return
    let totalCalls = 0
    let missingTimestampCalls = 0
    let earliestCallAt: string | undefined
    for (const nativeAt of toolNativeTimestampById.values()) {
      totalCalls++
      if (nativeAt) {
        if (!earliestCallAt || Date.parse(nativeAt) < Date.parse(earliestCallAt)) {
          earliestCallAt = nativeAt
        }
      } else {
        missingTimestampCalls++
      }
    }
    const summary: NativeToolTimestampSummary = {
      totalCalls,
      missingTimestampCalls,
      ...(earliestCallAt ? { earliestCallAt } : {})
    }
    current.nativeToolTimestamps = summary
  }
  let completedItems = new Set<string>()
  let userInputState: CodexUserInputState = { seenIds: new Set(), pendingInputs: [] }
  let asyncOuterCallByCell = new Map<string, string>()
  let transportCellByOuterCall = new Map<string, string>()
  let lastAt: string | undefined
  const compactionMarkers: CodexCompactionMarker[] = []

  const addAssistant = (text: string, at: string, messageId?: string, dedupeLastModel = false): void => {
    if (!current) return
    lastAssistant = text
    const previous = [...current.events].reverse().find((event) => event.kind === 'model' && event.stage === 'text')
    if (previous?.text === text && (dedupeLastModel || current.events.at(-1) === previous)) return
    current.events.push({
      id: `codex-assistant-${stableHash([current.providerTurnId, at, text]).slice(0, 16)}`,
      ts: at,
      runId,
      kind: 'model',
      stage: 'text',
      text,
      ...(messageId ? { messageId } : {})
    })
  }

  const finishUsage = (at: string): void => {
    if (!current || usageFinished) return
    usageFinished = true
    if (turnModels.size > 0) {
      const modelIds = [...turnModels].sort()
      current.events.push({
        id: `codex-model-${stableHash([current.providerTurnId, modelIds]).slice(0, 16)}`,
        ts: at,
        runId,
        kind: 'harness',
        stage: 'provider_model',
        runtimeMetadata: { modelIds, complete: true }
      })
    }
    if (!usageObserved) return
    if (latestTurnCumulative && !turnBaselineProven) {
      // Cumulative frames exist but nothing proves what the session had already spent before this
      // turn: `latest - 0` would report the whole session as one turn. Report the gap instead.
      current.events.push({
        id: `codex-usage-baseline-missing-${stableHash([current.providerTurnId, latestTurnCumulative]).slice(0, 16)}`,
        ts: at,
        runId,
        kind: 'harness',
        stage: 'usage_baseline_missing'
      })
      return
    }
    const finalUsage = latestTurnCumulative ? codexTurnUsageDelta(latestTurnCumulative, turnUsageBaseline) : usage
    const model = turnModels.size === 1 ? [...turnModels][0] : undefined
    const context = model && contextWindow && lastRequestInputTokens != null
    current.events.push({
      id: `codex-usage-${stableHash([current.providerTurnId, finalUsage]).slice(0, 16)}`,
      ts: at,
      runId,
      kind: 'harness',
      stage: 'result',
      ...finalUsage,
      ...(model ? { modelUsage: [{ model, ...(context ? { contextWindow } : {}) }] } : {}),
      ...(context ? {
        contextTokens: lastRequestInputTokens,
        contextModel: model,
        contextUsageSource: 'codex_rollout_last_usage',
        contextUsageQuality: 'exact' as const
      } : {})
    })
    current.observable.usage = true
  }

  const addToolCall = (payload: Record<string, unknown>, at: string, explicitAt?: string): void => {
    if (!current) return
    const outerId = stringAt(payload, 'call_id', 'callId', 'id') ?? `call-${stableHash([payload, at]).slice(0, 16)}`
    if (logicalIdsByOuterCall.has(outerId)) return
    const name = stringAt(payload, 'name') ?? ''
    if (name === 'wait' || name === 'write_stdin') {
      const input = callInput(payload)
      const rawCellId = input.cell_id ?? input.session_id
      const cellId = typeof rawCellId === 'string' || typeof rawCellId === 'number' ? String(rawCellId) : undefined
      if (cellId) transportCellByOuterCall.set(outerId, cellId)
      return
    }
    const calls = normalizedCodexCalls(payload)
    const logicalIds: string[] = []
    for (let index = 0; index < calls.length; index++) {
      const call = calls[index]
      const toolUseId = calls.length === 1 ? outerId : `${outerId}:${call.suffix ?? index + 1}`
      const invocation = toolInvocation(call.tool, call.input)
      const cls = classifyTool(invocation.tool, invocation.input)
      const file = fileOpOf(invocation.tool, invocation.input)
      const danger = classifyDanger(invocation.tool, invocation.input ?? {})
      current.events.push(...inferredSkillEvents(invocation.tool, invocation.input ?? {}, runId, at, toolUseId))
      current.events.push({
        id: `codex-tool-${stableHash([toolUseId, call.tool]).slice(0, 16)}`,
        ts: at,
        runId,
        kind: cls.kind,
        stage: `${cls.kind}:${cls.name}`,
        tool: invocation.tool,
        name: cls.name,
        toolUseId,
        input: invocation.input,
        ...invocation.mcp,
        ...file,
        ...(danger ? { danger } : {})
      })
      logicalIds.push(toolUseId)
      toolById.set(toolUseId, call.tool)
      toolNativeTimestampById.set(toolUseId, explicitAt ?? null)
    }
    if (logicalIds.length) {
      logicalIdsByOuterCall.set(outerId, logicalIds)
      current.pendingToolCalls.add(outerId)
      current.observable.tools = true
      current.observable.mcps = true
      current.observable.errors = true
      if (current.events.some((event) => event.kind === 'skill')) current.observable.skills = true
      syncNativeToolTimestamps()
    }
  }

  const addToolOutput = (payload: Record<string, unknown>, at: string): void => {
    if (!current) return
    const outerId = stringAt(payload, 'call_id', 'callId', 'id')
    if (!outerId || completedToolOutputs.has(outerId)) return
    completedToolOutputs.add(outerId)
    const rawOutput = payload.output ?? payload.result ?? payload.tools ?? payload.error
    const output = outputText(rawOutput)
    const transportCell = transportCellByOuterCall.get(outerId)
    const targetOuterId = transportCell ? asyncOuterCallByCell.get(transportCell) : undefined
    const logicalOuterId = targetOuterId ?? outerId
    const ids = logicalIdsByOuterCall.get(logicalOuterId) ?? [logicalOuterId]
    const cellId = runningCellId(output)
    if (cellId) {
      asyncOuterCallByCell.set(cellId, logicalOuterId)
      return
    }
    if (rejectedBeforeExecution(output)) {
      const rejected = new Set(ids)
      current.events = current.events.filter((event) => !event.toolUseId || !rejected.has(event.toolUseId))
      for (const id of ids) {
        toolById.delete(id)
        toolNativeTimestampById.delete(id)
      }
      logicalIdsByOuterCall.delete(logicalOuterId)
      current.pendingToolCalls.delete(logicalOuterId)
      syncNativeToolTimestamps()
      return
    }
    const indexed = indexedToolOutputs(rawOutput, ids.length)
    for (let index = 0; index < ids.length; index++) {
      const toolUseId = ids[index]
      const logicalOutput = indexed[index]
      const resultOutput = logicalOutput?.output ?? output
      const failed = logicalOutput?.failed ?? outputFailed(payload, resultOutput)
      current.events.push({
        id: `codex-result-${stableHash([toolUseId, resultOutput]).slice(0, 16)}`,
        ts: at,
        runId,
        kind: 'tool',
        stage: 'tool_result',
        tool: toolById.get(toolUseId),
        toolUseId,
        text: resultOutput,
        output: resultOutput,
        isError: failed
      })
    }
    current.pendingToolCalls.delete(logicalOuterId)
    if (transportCell) asyncOuterCallByCell.delete(transportCell)
  }

  for (const line of content.split('\n')) {
    if (!line.trim()) continue
    let row: Record<string, unknown>
    try {
      row = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const type = stringAt(row, 'type')
    const payload = nestedRecord(row, 'payload') ?? {}
    const explicitAt = explicitTimestampOf(row)
    const at = timestampOf(row)
    lastAt = at
    if (type === 'session_meta' || type === 'turn_context' || type === 'event_msg' || type === 'response_item') sawCodexLine = true
    if (type === 'session_meta' && !identitySeen) {
      identitySeen = true
      identity = codexIdentityFromSessionMeta(payload)
      continue
    }
    if (type === 'event_msg' && payload.type === 'task_started') {
      if (current) flushCodexUserInputs(current, runId, userInputState)
      finishUsage(usageTerminalAt ?? at)
      const attribution = nestedRecord(payload, 'turn_attribution')
      current = {
        providerTurnId: stringAt(payload, 'turn_id', 'turnId'),
        ...(stringAt(attribution ?? {}, 'parent_turn_id', 'parentTurnId') ? { parentTurnId: stringAt(attribution ?? {}, 'parent_turn_id', 'parentTurnId') } : {}),
        userText: '',
        startedAt: at,
        events: [],
        observable: {
          tools: true,
          skills: true,
          mcps: true,
          hooks: false,
          usage: false,
          files: false,
          errors: true
        },
        childThreads: [],
        pendingToolCalls: new Set(),
        nativeToolTimestamps: { totalCalls: 0, missingTimestampCalls: 0 }
      }
      turns.push(current)
      turnUsageBaseline = { ...cumulativeUsage }
      turnBaselineProven = sawCumulativeFrame
      latestTurnCumulative = undefined
      usage = { tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0 }
      lastUsageFilter = new CodexUsageDeltaFilter()
      usageObserved = false
      usageFinished = false
      usageTerminalAt = undefined
      turnModels = new Set()
      lastRequestInputTokens = undefined
      lastAssistant = undefined
      logicalIdsByOuterCall = new Map()
      toolById = new Map()
      toolNativeTimestampById = new Map()
      completedToolOutputs = new Set()
      completedItems = new Set()
      userInputState = { seenIds: new Set(), pendingInputs: [] }
      asyncOuterCallByCell = new Map()
      transportCellByOuterCall = new Map()
      continue
    }
    if (!current) continue

    const compaction = codexCompactionMarker(type, payload, at)
    if (compaction) {
      compactionMarkers.push(compaction)
      continue
    }

    if (type === 'turn_context') {
      const model = stringAt(payload, 'model')
      if (model) turnModels.add(model)
      continue
    }

    const hook = codexHookEvent(payload, runId, at)
    if (hook) {
      current.events.push(hook)
      current.observable.hooks = true
      continue
    }

    if (type === 'event_msg' && payload.type === 'user_message') {
      const text = stringAt(payload, 'message', 'text', 'prompt') ?? textContent(payload.content)
      recordCodexUserInput(text ?? '', at, stringAt(payload, 'id', 'message_id', 'messageId'), userInputState, 'event_msg_user_message')
      continue
    }
    if (type === 'event_msg' && payload.type === 'item_completed') {
      const item = nestedRecord(payload, 'item')
      const itemId = stringAt(item ?? {}, 'id', 'event_id', 'eventId')
      if (itemId && completedItems.has(itemId)) continue
      if (itemId) completedItems.add(itemId)
      recordCodexItemCompleted(payload, identity, current, toolById, runId, at)
      continue
    }
    if (type === 'event_msg' && payload.type === 'sub_agent_activity') {
      recordCodexSubAgentActivity(payload, current, toolById, runId, at)
      continue
    }
    if (type === 'event_msg' && payload.type === 'patch_apply_end') {
      appendCodexPatchResult(current, payload, runId, at, logicalIdsByOuterCall, toolById)
      continue
    }
    if (type === 'event_msg' && payload.type === 'token_count') {
      const info = nestedRecord(payload, 'info') ?? {}
      const last = nestedRecord(info, 'last_token_usage')
      const total = nestedRecord(info, 'total_token_usage')
      const window = info.model_context_window
      if (typeof window === 'number' && Number.isFinite(window) && window > 0) contextWindow = window
      if (last && typeof last.input_tokens === 'number' && Number.isFinite(last.input_tokens) && last.input_tokens >= 0) {
        lastRequestInputTokens = last.input_tokens
      }
      if (total) {
        const counters = codexUsageCounters(total)
        if (!sawCumulativeFrame) {
          // First frame of this window: derive the cumulative the session had before it, so the first
          // turn counts its own request instead of the session's lifetime total.
          const baseline = codexBaselineFromLastFrame(total, last)
          if (baseline) {
            cumulativeUsage = { ...baseline }
            turnUsageBaseline = { ...baseline }
            turnBaselineProven = true
          }
        }
        latestTurnCumulative = counters
        cumulativeUsage = { ...counters }
        sawCumulativeFrame = true
        usageObserved = true
      }
      if (last && lastUsageFilter.admit(last)) {
        const add = (key: string): number => typeof last[key] === 'number' && Number.isFinite(last[key]) ? last[key] as number : 0
        usage.tokensIn += add('input_tokens')
        usage.tokensOut += add('output_tokens')
        usage.cacheReadTokens += add('cached_input_tokens')
        usage.cacheCreationTokens += add('cache_write_input_tokens')
        usage.reasoningTokens += add('reasoning_output_tokens')
        usageObserved = true
      }
      continue
    }
    if (type === 'event_msg' && payload.type === 'agent_message') {
      const assistant = stringAt(payload, 'message', 'text') ?? textContent(payload.content)
      if (assistant) addAssistant(assistant, at, stringAt(payload, 'id'))
      continue
    }
    if (type === 'event_msg' && payload.type === 'task_complete') {
      const turnId = stringAt(payload, 'turn_id', 'turnId')
      if (current.providerTurnId && turnId !== current.providerTurnId) continue
      if (current.terminalStatus) continue
      usageTerminalAt = at
      current.completedAt = at
      current.terminalStatus = terminalStatus(payload, payload.error != null ? 'failed' : 'completed')
      const assistant = stringAt(payload, 'last_agent_message', 'lastAgentMessage') ?? lastAssistant
      if (assistant) addAssistant(assistant, at, stringAt(payload, 'id'), true)
      if (payload.error != null) current.events.push({
        id: `codex-error-${stableHash([current.providerTurnId, payload.error]).slice(0, 16)}`,
        ts: at,
        runId,
        kind: 'harness',
        stage: 'task_error',
        text: summarize(payload.error),
        output: summarize(payload.error),
        isError: true
      })
      continue
    }
    if (type === 'event_msg' && payload.type === 'turn_aborted') {
      const turnId = stringAt(payload, 'turn_id', 'turnId')
      if (current.providerTurnId && turnId !== current.providerTurnId) continue
      if (current.terminalStatus) continue
      const canonicalCompletedAt = epochSecondsAt(payload, 'completed_at', 'completedAt')
      const canonicalStartedAt = epochSecondsAt(payload, 'started_at', 'startedAt')
      const durationMs = typeof payload.duration_ms === 'number' && Number.isFinite(payload.duration_ms) && payload.duration_ms >= 0
        ? Math.round(payload.duration_ms)
        : undefined
      const hasCanonicalTiming = !!canonicalCompletedAt || !!canonicalStartedAt || durationMs != null
      const canonicalWallMs = canonicalCompletedAt && canonicalStartedAt
        ? Date.parse(canonicalCompletedAt) - Date.parse(canonicalStartedAt)
        : undefined
      if (hasCanonicalTiming && (
        !canonicalCompletedAt || !canonicalStartedAt || durationMs == null ||
        canonicalWallMs == null || canonicalWallMs < 0 || durationMs > canonicalWallMs + 999
      )) {
        continue
      }
      const completedAt = canonicalCompletedAt ?? at
      usageTerminalAt = completedAt
      current.completedAt = completedAt
      if (canonicalStartedAt) current.startedAt = canonicalStartedAt
      if (durationMs != null) current.durationMs = durationMs
      current.terminalStatus = terminalStatus(payload, 'interrupted')
      continue
    }
    if (type !== 'response_item') continue

    const itemType = stringAt(payload, 'type')
    if (itemType === 'message' && stringAt(payload, 'role') === 'user') {
      recordCodexUserInput(textContent(payload.content) ?? '', at, stringAt(payload, 'id', 'message_id', 'messageId'), userInputState, 'response_item_user')
      continue
    }
    if (itemType === 'message' && stringAt(payload, 'role') === 'assistant') {
      const assistant = textContent(payload.content)
      if (assistant) addAssistant(assistant, at, stringAt(payload, 'id'))
      continue
    }
    if (itemType === 'agent_message') {
      const assistant = stringAt(payload, 'message', 'text') ?? textContent(payload.content)
      if (assistant) addAssistant(assistant, at, stringAt(payload, 'id'))
      continue
    }
    if (itemType === 'reasoning') {
      const thinking = textContent(payload.summary) ?? stringAt(payload, 'text')
      if (thinking) current.events.push({
        id: `codex-thinking-${stableHash([current.providerTurnId, at, thinking]).slice(0, 16)}`,
        ts: at,
        runId,
        kind: 'model',
        stage: 'thinking',
        thinking,
        ...(stringAt(payload, 'id') ? { messageId: stringAt(payload, 'id') } : {})
      })
      continue
    }

    const isCall = itemType === 'custom_tool_call' || itemType === 'function_call'
    if (isCall) {
      addToolCall(payload, at, explicitAt)
      continue
    }

    const isOutput = itemType === 'custom_tool_call_output' || itemType === 'function_call_output'
    if (isOutput) {
      addToolOutput(payload, at)
    }
  }
  const injectedSkill = current ? flushCodexUserInputs(current, runId, userInputState) : undefined
  if (usageTerminalAt || lastAt) finishUsage((usageTerminalAt ?? lastAt)!)
  attachCodexCompactions(turns, compactionMarkers, runId)
  return {
    recognized: sawCodexLine && turns.length > 0,
    turns: finalizeCodexTurns(turns, current, injectedSkill),
    identity
  }
}
