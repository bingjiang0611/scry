import { createRoot } from 'react-dom/client'
import { unavailableWorkspaceSelection } from './workspace-selection-unavailable'
import { App } from '../../src/renderer/App'
import { LlmPerformanceObserver } from '../../src/main/llm-performance'
import { RunRegistry } from '../../src/main/run-registry'
import type { ActiveRun } from '../../src/shared/trace'
import type { TraceEvent } from '../../src/shared/trace'
import { QUOTA_PROVIDER_IDS, type AgentQuota } from '../../src/shared/agent-quota'
import { summarizeRunningLlmSessions, type LlmPerformanceHistoryRow } from '../../src/shared/llm-performance'
import '../../src/renderer/styles.css'
import '../../src/renderer/motion.css'
import '../../src/renderer/analytics-page.css'
import '../../src/renderer/inventory-evidence.css'
import '../../src/renderer/session-evidence.css'
import '../../src/renderer/codex-alignment.css'

// Full production App + production observer, isolated bridge. No Provider or real user data.
localStorage.clear()
document.documentElement.dataset.platform = 'macos'
const traceListeners = new Set<(events: TraceEvent[]) => void>()
const doneListeners = new Set<(event: { runId: string }) => void>()
const rows: LlmPerformanceHistoryRow[] = []
const emptyAggregate = {
  inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
  costUsd: null, turns: 0, usageRows: 0, inputKnownRows: 0, outputKnownRows: 0, cacheReadKnownRows: 0,
  cacheWriteKnownRows: 0, reasoningKnownRows: 0, tokenKnownRows: 0, costKnownRows: 0,
  exactCostRows: 0, providerReportedCostRows: 0, estimatedCostRows: 0, inferredCostRows: 0
}
const days = Array.from({ length: 7 }, (_, index) => {
  const date = new Date(Date.now() - (6 - index) * 86_400_000)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
})
// Two Agents with a trivial ledger row so the shared Agent filter and cost tab have real options.
const tiny = { ...emptyAggregate, inputTokens: 10, outputTokens: 2, turns: 1, usageRows: 1, inputKnownRows: 1, outputKnownRows: 1, tokenKnownRows: 1 }
const emptyAnalytics = {
  status: 'ready' as const, rangeDays: 7 as const, fromDay: days[0], toDay: days.at(-1)!, observedAt: Date.now(), days,
  totals: { ...tiny, turns: 2 },
  byDay: days.map((day, index) => ({ day, ...(index === days.length - 1 ? { ...tiny, turns: 2 } : emptyAggregate) })),
  dailyByProvider: [],
  dailyByAgent: days.map((day, index) => ({ day, agent: index === days.length - 1 ? 'antigravity' as const : 'pi' as const,
    ...(index === days.length - 1 ? tiny : emptyAggregate) })),
  byProvider: [],
  byAgent: [{ agent: 'pi' as const, ...tiny }, { agent: 'antigravity' as const, ...tiny }],
  byModel: [
    { agent: 'pi' as const, provider: 'codex' as const, gateway: 'openai-codex', model: 'fixture-model', ...tiny },
    { agent: 'antigravity' as const, provider: 'antigravity' as const, gateway: undefined, model: 'model-agy', ...tiny }
  ]
}
// Synthetic history supplies speed for two models and first-token evidence for fast-model.
// Failed and unmeasured rows exercise suppression of metric values.
const historyRow = (runId: string, minutesAgo: number, model: string, speed: number | undefined, failed = false, firstTokenMs?: number): LlmPerformanceHistoryRow => ({
  runId, ts: new Date(Date.now() - minutesAgo * 60_000).toISOString(), providerId: 'pi', model, networkLabel: '', failed,
  performance: { state: 'complete', observedAt: new Date().toISOString(), networkLabel: '', streamCharacters: 0, recentOutput: [], windowMs: 3000,
    streamDurationMs: 0, ...(speed == null ? {} : { outputTokens: speed * 10, apiDurationMs: 10_000, apiTokensPerSecond: speed, tokenTimingSource: 'observed_calls' as const, llmCalls: 3 }),
    ...(firstTokenMs == null ? {} : { firstTokenMs, firstTokenCalls: 3 }) }
})
for (const [index, minutesAgo] of [30, 40, 50, 60, 70].entries()) rows.push(historyRow(`fast-${index}`, minutesAgo, 'fast-model', 60 + index, false, 1000 + index * 500))
for (const [index, minutesAgo] of [35, 45, 55].entries()) rows.push(historyRow(`slow-${index}`, minutesAgo, 'slow-model', 20 + index))
const agy = historyRow('agy', 38, 'model-agy', undefined)
rows.push(historyRow('failed-fast', 42, 'fast-model', 999, true, 99_000), historyRow('unmeasured', 44, 'unmeasured-model', undefined), {
  ...agy, providerId: 'antigravity', performance: { ...agy.performance, firstOutputWaitMs: 14000, outputTokens: 40 }
})
rows.reverse()
const registry = new RunRegistry<ActiveRun, { runId: string }>()
const dataListeners = new Set<(event: { runId: string; kind: 'turn_recorded' }) => void>()
const clocks = new Map<string, { time: number; observer: LlmPerformanceObserver }>()
const epoch = Date.now() - 10_000
for (const [runId, providerId, cwd] of [['first', 'claude', '/project-a'], ['second', 'pi', '/project-b'], ['waiting', 'codex', '/project-c']] as const) {
  const clock = { time: 0, observer: undefined as unknown as LlmPerformanceObserver }
  clock.observer = new LlmPerformanceObserver('', { monotonic: () => clock.time, now: () => epoch + clock.time })
  clocks.set(runId, clock)
  registry.register({ runId, providerId, cwd, externalSessionId: runId, done: false, items: [], userText: '' }, { runId })
}
let failHistory = false
let failSummary = false
let summaryReads = 0
let historyReads = 0
let quotaRound = 0
const status = document.createElement('output')
status.id = 'performance-fixture-state'
status.hidden = true
const update = () => { status.textContent = JSON.stringify({ rows: rows.length, summaryReads, historyReads, dataListeners: dataListeners.size }) }
const publish = (runId: string, partial: Partial<TraceEvent>, at: number) => {
  const clock = clocks.get(runId)!
  clock.time = at
  const run = registry.get(runId)!.state
  const event: TraceEvent = { id: `${runId}-${run.items.length}`, runId, ts: new Date(epoch + at).toISOString(), kind: 'model', stage: 'text_delta', ...partial }
  event.llmPerformance = clock.observer.observe(event, run.items)
  run.llmPerformance = event.llmPerformance
  run.items.push(event)
  return event
}
const subscribe = <T,>(listeners: Set<T>) => (callback: T) => { listeners.add(callback); update(); return () => { listeners.delete(callback); update() } }
const noopSubscribe = () => () => {}
const agents = [{ id: 'claude', name: 'Claude Code', path: '/fixture/claude', bin: 'claude', health: { state: 'ready', transport: 'sdk' } }]
Object.defineProperty(window, 'scry', { value: {
  hostQueue: async () => ({ resolved: true, entries: [] }),
  restartNote: async () => ({ resolved: true, pending: false }),
  continueAfterRestart: async () => ({ ok: true }),
  releaseQueuedRun: async () => ({ ok: true }),
  setLegacyDiffPreviewDemand: async () => true,
  hostQueue: async () => ({ resolved: true, entries: [] }),
  restartNote: async () => ({ resolved: true, pending: false }),
  continueAfterRestart: async () => ({ ok: true }),
  releaseQueuedRun: async () => ({ ok: true }),
  usageAnalytics: async (rangeDays: 1 | 7 | 30 | 90) => ({ ...emptyAnalytics, rangeDays, fromDay: days[0], toDay: days.at(-1)! }),
  usageCredits: async (rangeDays: 1 | 7 | 30 | 90) => ({ ...emptyAnalytics, rangeDays, fromDay: days[0], toDay: days.at(-1)! }),
  agentQuotas: async (providerId?: AgentQuota['providerId']): Promise<AgentQuota[]> => {
    if (providerId === undefined || providerId === QUOTA_PROVIDER_IDS[0]) quotaRound++
    const round = quotaRound
    if (round === 3) throw new Error('fixture quota unavailable')
    const observedAt = Date.now()
    const sample = { observedAt, source: 'fixture', status: 'available' as const }
    const quotas: AgentQuota[] = [
      { ...sample, providerId: 'antigravity', plan: 'AI Ultra', windows: [
        { label: 'Gemini · 5 小时', remainingPercent: 99, resetAt: observedAt + 57 * 60_000 },
        { label: 'Gemini · 7 天', remainingPercent: 2, resetAt: observedAt + 548 * 60_000 }
      ] },
      { ...sample, providerId: 'codex', plan: 'Plus', windows: [{ label: '5 小时', remainingPercent: 93 }] },
      { ...sample, providerId: 'qoder', windows: [{
        label: '个人额度', remainingPercent: round === 1 ? 67.5 : 42, remaining: round === 1 ? 675 : 420, total: 1000, unit: 'credits'
      }] },
      { ...sample, providerId: 'claude', windows: [{ label: '7 天', remainingPercent: 83, resetAt: observedAt - 1000 }] },
      { ...sample, providerId: 'opencode', status: 'partial', reason: '部分模型未提供额度', windows: [{ label: 'OpenCode Go · 7 天', remainingPercent: 71 }] }
    ]
    return providerId === undefined ? quotas : quotas.filter(quota => quota.providerId === providerId)
  },
  workspaceSelection: unavailableWorkspaceSelection,
  activeRun: async () => null, activeRuns: async () => [],
  onDataUpdated: subscribe(dataListeners),
  onTrace: subscribe(traceListeners), onTurnDone: subscribe(doneListeners), onError: noopSubscribe,
  listProjects: async () => [], recentFolders: async () => [],
  catalogHealth: async () => ({ status: 'ready', source: 'empty' }),
  detect: async () => agents, detectFast: async () => agents,
  listSkills: async () => ({ state: 'unavailable', data: null }),
  mcpSnapshot: async () => ({ state: 'unavailable', data: null }),
  usageStats: async () => null, stats: async () => null,
  runControls: async () => ({ mode: 'read', state: 'ready', data: { models: [], permissions: [{ id: 'default', label: '默认审批', description: 'fixture' }] } }),
  llmPerformanceHistory: async () => {
    historyReads++; update()
    if (failHistory) throw new Error('fixture history unavailable')
    return { rows: [...rows], invalidLines: 0, truncated: false }
  },
  llmPerformanceSummary: async () => {
    summaryReads++; update()
    if (failSummary) throw new Error('fixture summary unavailable')
    return summarizeRunningLlmSessions(registry.activeStates())
  }

} })
const controls = document.createElement('div')
controls.id = 'performance-fixture-controls'
// The strip must never scroll: a macOS overlay scrollbar captures pointer hit-testing
// right after scrollIntoView, which made the fixture report its own control buttons as
// obscured. Wrapping keeps every fixture button directly hit-testable.
controls.style.cssText = 'position:fixed;left:280px;right:0;bottom:0;z-index:99999;display:flex;flex-wrap:wrap;background:white;color:black;font:11px/1.4 system-ui'
for (const [id, action] of Object.entries({
  'performance-stream': () => {
    publish('first', { text: 'abc' }, 1000); publish('first', { text: 'def' }, 2000)
    publish('second', { text: 'other model' }, 3000)
    publish('second', { kind: 'harness', stage: 'runtime:llm_stream_end', llmCall: { outputTokens: 80, durationMs: 2000, firstTokenMs: 1500, model: 'pi-live-model' } }, 3100)
    publish('second', { text: 'still streaming' }, 3200)
  },
  'performance-group': () => {
    const source = registry.get('second')!.state
    for (const [index, tokensPerSecond, firstTokenMs, state] of [
      [1, 20, 500, 'tool'], [2, 90, 4000, 'waiting'], [3, undefined, undefined, 'waiting']
    ] as const) {
      const runId = `group-${index}`
      registry.register({
        ...source, runId, externalSessionId: runId, providerId: source.providerId, cwd: `/other-project-${index}`,
        llmPerformance: { ...source.llmPerformance!, state, apiTokensPerSecond: tokensPerSecond, firstTokenMs, firstOutputWaitMs: undefined }
      }, { runId })
    }
  },
  'performance-ungroup': () => {
    for (const runId of ['group-1', 'group-2', 'group-3']) registry.get(runId)!.state.done = true
  },
  'performance-focus': () => { registry.focus('waiting') },
  'performance-complete': () => {
    publish('first', { kind: 'harness', stage: 'result', tokensOut: 100, durationApiMs: 5000 }, 3000)
    const end = publish('first', { kind: 'harness', stage: 'runtime:turn_wall', durationMs: 3000 }, 3000)
    rows.unshift({ runId: 'first', ts: new Date().toISOString(), providerId: 'claude', model: 'fixture-model', networkLabel: '', failed: false, performance: end.llmPerformance! })
    registry.get('first')!.state.done = true
    dataListeners.forEach(listener => listener({ runId: 'first', kind: 'turn_recorded' }))
    update()
  },
  'performance-stop': () => {
    const end = publish('second', { kind: 'harness', stage: 'runtime:turn_wall' }, 4000)
    rows.unshift({ runId: 'second', ts: new Date().toISOString(), providerId: 'pi', model: 'pi-live-model', networkLabel: '', failed: true, performance: end.llmPerformance! })
    registry.get('second')!.state.done = true
    dataListeners.forEach(listener => listener({ runId: 'second', kind: 'turn_recorded' }))
  },
  'performance-empty': () => { registry.get('waiting')!.state.done = true },
  'performance-history-error': () => { failHistory = true },
  'performance-refresh': () => { dataListeners.forEach(listener => listener({ runId: 'first', kind: 'turn_recorded' })) },
  'performance-summary-error': () => { failSummary = true }

})) {
  const button = document.createElement('button')
  button.id = id
  button.textContent = id
  button.style.flex = '0 0 auto'
  button.onclick = action
  controls.append(button)
}
controls.append(status)
document.body.append(controls)
update()
createRoot(document.getElementById('root')!).render(<App />)
