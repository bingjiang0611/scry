import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActiveRun, TraceEvent } from '@shared/trace'
import type { AgentQuestionRequest, AgentStartResult } from '@shared/runtime'
import type { TurnDoneEvent, TurnErrorEvent } from './useAgentSession-helpers'
import type { TraceBacklogState } from '../env'
import { useAgentSession } from './useAgentSession'

const hooks = vi.hoisted(() => ({
  index: 0,
  slots: [] as unknown[],
  effects: [] as (() => void | (() => void))[],
  mounting: true
}))

vi.mock('react', async (original) => ({
  ...await original<typeof import('react')>(),
  useRef: (initial: unknown) => hooks.slots[hooks.index++] ??= { current: initial },
  useState: (initial: unknown) => {
    const slot = hooks.index++
    if (!(slot in hooks.slots)) hooks.slots[slot] = initial
    return [hooks.slots[slot], (value: unknown) => {
      hooks.slots[slot] = typeof value === 'function' ? value(hooks.slots[slot]) : value
    }]
  },
  useMemo: (compute: () => unknown) => compute(),
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void | (() => void)) => {
    if (hooks.mounting) hooks.effects.push(effect)
  }
}))

let trace: (events: TraceEvent[]) => void
let question: (event: AgentQuestionRequest) => void
let done: (event: TurnDoneEvent) => void
let error: (event: TurnErrorEvent) => void
let health: (event: TraceBacklogState) => void
let frame: FrameRequestCallback | undefined
const start = vi.fn<() => Promise<AgentStartResult>>()
const focusRun = vi.fn<(runId: string) => Promise<ActiveRun | null>>()
const onTurnDone = vi.fn()
const traceResynchronized = vi.fn(async () => true)
const backgroundRun: ActiveRun = { runId: 'background', userText: 'Other session', items: [], done: false }
const focusedRunSnapshot = vi.fn<() => Promise<ActiveRun | null>>(async () => backgroundRun)
const cleanup: (() => void)[] = []

function render() {
  hooks.index = 0
  const session = useAgentSession({ onTurnDone })
  for (const effect of hooks.effects.splice(0)) {
    const dispose = effect()
    if (dispose) cleanup.push(dispose)
  }
  hooks.mounting = false
  return session
}

function text(runId: string): TraceEvent {
  return { runId, id: `${runId}-text`, ts: '2026-01-01T00:00:00Z', kind: 'model', stage: 'text', text: runId }
}

function approval(runId: string): AgentQuestionRequest {
  return { runId, questionId: `${runId}-approval`, questionKind: 'permission', questions: [] }
}

function deferredReceipt() {
  let resolve!: (result: AgentStartResult) => void
  const promise = new Promise<AgentStartResult>(accept => { resolve = accept })
  return { promise, resolve }
}

function flushFrame(): void {
  const callback = frame
  frame = undefined
  callback?.(0)
}

beforeEach(async () => {
  hooks.slots = []
  hooks.mounting = true
  frame = undefined
  vi.clearAllMocks()
  focusRun.mockReset()
  focusedRunSnapshot.mockReset()
  focusedRunSnapshot.mockImplementation(async () => backgroundRun)
  const unsubscribe = () => {}
  vi.stubGlobal('window', { scry: {
    activeRun: async () => null, start, focusRun, focusedRunSnapshot, traceResynchronized,
    onTrace: (listener: typeof trace) => { trace = listener; return unsubscribe },
    onQuestion: (listener: typeof question) => { question = listener; return unsubscribe },
    onTurnDone: (listener: typeof done) => { done = listener; return unsubscribe },
    onError: (listener: typeof error) => { error = listener; return unsubscribe },
    onTraceHealth: (listener: typeof health) => { health = listener; return unsubscribe }
  }, setTimeout: () => 1, clearTimeout: () => {} })
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frame = callback; return 1 })
  vi.stubGlobal('cancelAnimationFrame', () => { frame = undefined })
  render()
  await Promise.resolve()
  await Promise.resolve()
})

afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose()
  vi.unstubAllGlobals()
})

describe('useAgentSession broadcast ownership', () => {
  it.each(['draft', 'history'] as const)('ignores background trace, approvals and completion in idle %s', (view) => {
    if (view === 'history') render().replaceWithParsedSession('history', [{ userText: 'Old prompt', items: [] }])
    done({ runId: 'background' })
    trace([text('background')])
    question(approval('background'))
    error({ runId: 'other-background', message: 'Background failure' })
    flushFrame()
    const session = render()
    expect(session.turns.map(turn => turn.userText)).toEqual(view === 'history' ? ['Old prompt'] : [])
    expect(session.pendingQuestions).toEqual([])
    expect(session.currentRunId).toBeNull()
    expect(onTurnDone).toHaveBeenCalledWith({ runId: 'background' })
  })

  it('does not recover an unrelated run from trace health while idle', async () => {
    health({ degraded: true, resyncRequired: true, generation: 1, skippedEvents: 1,
      bufferedEvents: 0, bufferedBytes: 0, inFlightBytes: 0 })
    await Promise.resolve()
    expect(render().turns).toEqual([])
    expect(traceResynchronized).not.toHaveBeenCalled()
  })

  it('keeps adopting a started run when trace health resyncs the same focused run', async () => {
    const run: ActiveRun = { runId: 'mine', userText: 'My prompt', items: [], done: false }
    let resolveFocus!: (run: ActiveRun | null) => void
    focusRun.mockImplementationOnce(() => new Promise(resolve => { resolveFocus = resolve }))
    focusedRunSnapshot
      .mockImplementationOnce(async () => run)
      .mockImplementationOnce(async () => run)
    const adopting = render().adoptStartedRun('mine')
    health({ degraded: true, resyncRequired: true, generation: 2, skippedEvents: 1,
      bufferedEvents: 0, bufferedBytes: 0, inFlightBytes: 0 })
    resolveFocus(run)
    await expect(adopting).resolves.toEqual({ status: 'focused', run })
  })

  it('cancels an in-flight trace-health resync when focus switches to another run', async () => {
    const previous: ActiveRun = { runId: 'mine', userText: 'My prompt', items: [], done: false }
    let resolveSnapshot!: (run: ActiveRun | null) => void
    focusedRunSnapshot.mockImplementationOnce(() => new Promise(resolve => { resolveSnapshot = resolve }))
    render().prepareRunFocus('mine')
    health({ degraded: true, resyncRequired: true, generation: 2, skippedEvents: 1,
      bufferedEvents: 0, bufferedBytes: 0, inFlightBytes: 0 })
    render().prepareRunFocus('other')
    resolveSnapshot(previous)
    await Promise.resolve()
    await Promise.resolve()
    expect(render().turns).toEqual([])
  })

  it('replays early events only for the run named by the local start receipt', async () => {
    const receipt = deferredReceipt()
    start.mockReturnValueOnce(receipt.promise)
    const sent = render().send('My prompt')
    trace([text('background'), text('mine')])
    question(approval('background'))
    question(approval('mine'))
    done({ runId: 'background' })
    expect(render().pendingQuestions).toEqual([])
    expect(render().turns.map(turn => turn.userText)).toEqual(['My prompt'])
    receipt.resolve({ runId: 'mine' })
    await sent
    expect(render().turns).toMatchObject([{ runId: 'mine', done: false, items: [text('mine')] }])
    expect(render().pendingQuestions).toEqual([approval('mine')])
    done({ runId: 'mine' })
    expect(render().turns[0].done).toBe(true)
    expect(render().pendingQuestions).toEqual([])
  })

  it('preserves early events when the host focuses the local run before acknowledging start', async () => {
    const receipt = deferredReceipt()
    start.mockReturnValueOnce(receipt.promise)
    const sent = render().send('My prompt')
    trace([text('background'), text('mine')])
    question(approval('mine'))
    const session = render()
    session.prepareRunFocus('mine')
    session.replaceWithParsedSession('mine', [], {
      activeRun: { runId: 'mine', userText: 'My prompt', items: [], done: false }
    })
    receipt.resolve({ runId: 'mine' })
    await sent
    expect(render().turns).toMatchObject([{ runId: 'mine', done: false, items: [text('mine')] }])
    expect(render().pendingQuestions).toEqual([approval('mine')])
  })

  it('replays early completion after trace and suppresses already-ended approvals', async () => {
    const receipt = deferredReceipt()
    start.mockReturnValueOnce(receipt.promise)
    const sent = render().send('My prompt')
    trace([text('mine')])
    question(approval('mine'))
    done({ runId: 'mine' })
    expect(render().running).toBe(true)
    receipt.resolve({ runId: 'mine' })
    await sent
    expect(render().turns).toMatchObject([{ runId: 'mine', done: true, items: [text('mine')] }])
    expect(render().pendingQuestions).toEqual([])
    expect(render().running).toBe(false)
  })

  it('discards early events when the view changes before the start receipt', async () => {
    const receipt = deferredReceipt()
    start.mockReturnValueOnce(receipt.promise)
    const sent = render().send('My prompt')
    render().clearTurns()
    trace([text('mine')])
    question(approval('mine'))
    done({ runId: 'mine' })
    receipt.resolve({ runId: 'mine' })
    await sent
    expect(render().turns).toEqual([])
    expect(render().pendingQuestions).toEqual([])
    expect(render().running).toBe(false)
  })
})
