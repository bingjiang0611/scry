import { describe, expect, it } from 'vitest'
import type { ActiveRun, TraceEvent } from '@shared/trace'
import { restoreSessionTurns } from './useAgentSession-history'

function trace(id: string, text: string): TraceEvent {
  return { id, text, runId: 'run', ts: '2026-11-22T00:00:00Z', kind: 'model', stage: 'text' }
}

it('installs the host timeline and applies focus events outside the snapshot', () => {
  const activeRun: ActiveRun = {
    runId: 'run', userText: '当前问题', done: false, items: [trace('shared', '宿主的内容')]
  }
  const previous = [{ ...activeRun, items: [trace('stale-local', '过期内容'), trace('shared', '旧版本')] }]
  const history = [{ runId: 'old', userText: '导入前的问题', items: [], done: true }]
  const page = {
    turns: history, offset: 0, totalTurns: 1, hasOlder: false, completeness: 'complete' as const,
    projection: { sessionKey: 'session', legacyBefore: true as const, activeRun }
  }
  const receipt = [trace('shared', '已经包含在首页'), trace('new', '首页读完后的内容')]
  const displayed = restoreSessionTurns(previous, 'session', history, activeRun, page, receipt, [], new Set())
  expect(displayed.map((turn) => turn.runId)).toEqual(['old', 'run'])
  expect(displayed[1]?.items).toEqual([trace('shared', '宿主的内容'), trace('new', '首页读完后的内容')])
})

it('replays a result supersession received while the host page was in flight', () => {
  const result: TraceEvent = { ...trace('result', '此前的结果'), kind: 'harness', stage: 'result' }
  const activeRun: ActiveRun = { runId: 'run', userText: '当前问题', done: false, items: [result] }
  const page = {
    turns: [], offset: 0, totalTurns: 0, hasOlder: false, completeness: 'complete' as const,
    projection: { sessionKey: 'session', activeRun }
  }
  const superseded: TraceEvent = { ...result, stage: 'result_superseded' }
  expect(restoreSessionTurns([], 'session', [], activeRun, page, [superseded], [], new Set())[0]?.items).toEqual([])
})

// The page is read before its active-run check: a run that ends in between is neither archived in
// the page nor active in its projection. Seen on the native bench as a completed turn whose reply
// never appeared (a shell with no prompt, rebuilt from the trace that arrived after the page).
describe('a followed run that ended while its history page was read', () => {
  const live: ActiveRun = {
    runId: 'run-9', userText: '第 9 轮', done: true, items: [trace('reply', '第 9 轮的回复')].map((item) => ({ ...item, runId: 'run-9' }))
  }
  const history = [{ runId: 'run-8', userText: '第 8 轮', items: [], done: true }]
  const page = (turns: typeof history) => ({
    turns, offset: 0, totalTurns: turns.length, hasOlder: false, completeness: 'complete' as const,
    projection: { sessionKey: 'session', activeRun: null }
  })

  it('keeps the live turn and its reply when the page has neither', () => {
    const displayed = restoreSessionTurns([...history, live], 'session', history, null, page(history), [], [], new Set(), 'run-9')
    expect(displayed.map((turn) => turn.runId)).toEqual(['run-8', 'run-9'])
    expect(displayed[1]).toBe(live)
  })

  it('uses the archived turn once the page carries the run', () => {
    const archived = [...history, { runId: 'run-9', userText: '第 9 轮', items: [], done: true }]
    const displayed = restoreSessionTurns([...history, live], 'session', archived, null, page(archived), [], [], new Set(), 'run-9')
    expect(displayed.map((turn) => turn.runId)).toEqual(['run-8', 'run-9'])
    expect(displayed[1]).not.toBe(live)
  })

  it('does not add the run twice when the page archived it under a provider turn id', () => {
    const archived = [...history, { runId: 'session-1', userText: '第 9 轮', items: [], done: true }]
    const displayed = restoreSessionTurns([...history, live], 'session', archived, null, page(archived), [], [], new Set(), 'run-9')
    expect(displayed.map((turn) => turn.runId)).toEqual(['run-8', 'session-1'])
  })

  it('does not carry turns over when no run is followed or the run was cleared', () => {
    expect(restoreSessionTurns([...history, live], 'session', history, null, page(history), [], [], new Set()).map((turn) => turn.runId)).toEqual(['run-8'])
    expect(restoreSessionTurns([...history, live], 'session', history, null, page(history), [], [], new Set(['run-9']), 'run-9').map((turn) => turn.runId)).toEqual(['run-8'])
  })
})
