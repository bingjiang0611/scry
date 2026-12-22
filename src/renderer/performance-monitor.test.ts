import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasProjectedOutput, installRendererPerformanceMonitor, RendererPerformanceAccumulator } from './performance-monitor'
import type { SessionHistoryPage } from '@shared/session-history'

describe('renderer performance accumulator', () => {
  it('aggregates frame gaps and long tasks by bounded windows, then resets', () => {
    const accumulator = new RendererPerformanceAccumulator()
    accumulator.recordFrame(16)
    accumulator.recordFrame(55)
    accumulator.recordLongTask(52.25)
    accumulator.recordLongTask(70.05)

    expect(accumulator.snapshotAndReset(5_000)).toEqual({
      windowMs: 5_000,
      frameCount: 2,
      slowFrameCount: 1,
      maxFrameGapMs: 55,
      longTaskCount: 2,
      longTaskTotalMs: 122.3,
      longestLongTaskMs: 70.1
    })
    expect(accumulator.snapshotAndReset(5_000)).toMatchObject({
      frameCount: 0,
      longTaskCount: 0,
      maxFrameGapMs: 0
    })
  })
})

it('attributes snapshot output only to the currently received run', () => {
  const event = { id: 'text', runId: 'new-run', ts: '2026-01-01T00:00:00Z', kind: 'model' as const, stage: 'text' as const, text: 'Visible reply' }
  const archived = { runId: 'archived-run', userText: 'prompt', items: [{ ...event, runId: 'archived-run' }] }
  const page: SessionHistoryPage = {
    turns: [archived], offset: 0, totalTurns: 1, hasOlder: false, completeness: 'complete',
    projection: { sessionKey: 'session', activeRun: { runId: 'new-run', userText: 'prompt', items: [event], done: false } }
  }
  expect(hasProjectedOutput(page, 'new-run')).toBe(true)
  expect(hasProjectedOutput(page, 'archived-run')).toBe(true)
  expect(hasProjectedOutput(page, 'unrelated')).toBe(false)
  expect(hasProjectedOutput({ ...page, projection: undefined }, 'archived-run')).toBe(false)
  expect(hasProjectedOutput({ ...page, projection: { sessionKey: 'session', activeRun: null } }, 'new-run')).toBe(false)
})


afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('samples frames only while the page is active instead of forcing idle frames', () => {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  const frames = new Map<number, (timestamp: number) => void>()
  let nextFrameId = 0
  let interval: (() => void) | undefined
  const windowListeners = new Map<string, Set<EventListener>>()
  const documentListeners = new Map<string, Set<EventListener>>()
  let mutationCallback: (() => void) | undefined
  const fakeWindow = {
    setInterval: (callback: () => void) => { interval = callback; return 1 },
    clearInterval: () => { interval = undefined },
    addEventListener: (event: string, listener: EventListener) => {
      const set = windowListeners.get(event) ?? new Set()
      set.add(listener)
      windowListeners.set(event, set)
    },
    removeEventListener: (event: string, listener: EventListener) => { windowListeners.get(event)?.delete(listener) }
  }
  const fakeDocument = {
    visibilityState: 'visible',
    documentElement: {},
    getAnimations: () => [],
    addEventListener: (event: string, listener: EventListener) => {
      const set = documentListeners.get(event) ?? new Set()
      set.add(listener)
      documentListeners.set(event, set)
    },
    removeEventListener: (event: string, listener: EventListener) => { documentListeners.get(event)?.delete(listener) }
  }
  vi.stubGlobal('document', fakeDocument)
  vi.stubGlobal('window', fakeWindow)
  vi.stubGlobal('requestAnimationFrame', (callback: (timestamp: number) => void) => {
    const id = ++nextFrameId
    frames.set(id, callback)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id) })
  vi.stubGlobal('MutationObserver', class {
    constructor(callback: () => void) { mutationCallback = callback }
    observe(): void {}
    disconnect(): void {}
  })
  vi.stubGlobal('PerformanceObserver', class {
    observe(): void {}
    disconnect(): void {}
  })

  const report = vi.fn()
  const dispose = installRendererPerformanceMonitor(report, 5_000)
  const runNextFrame = (): void => {
    const next = frames.entries().next().value
    if (!next) throw new Error('no scheduled frame')
    frames.delete(next[0])
    next[1](now)
  }
  expect(frames.size).toBe(1)
  for (let i = 0; i < 26; i++) {
    now += 16
    runNextFrame()
  }
  expect(frames.size).toBe(0)

  mutationCallback?.()
  expect(frames.size).toBe(1)
  now += 16
  runNextFrame()
  now = 5_000
  interval?.()
  expect(report).toHaveBeenCalledTimes(1)
  expect(report.mock.calls[0][0]).toMatchObject({ windowMs: 5_000, slowFrameCount: 0 })
  expect(frames.size).toBe(1)

  dispose()
  expect(frames.size).toBe(0)
})
