import type { RendererPerformanceSample } from '@shared/performance'
import type { SessionHistoryPage } from '@shared/session-history'
import type { TraceEvent } from '@shared/trace'

const historyOutputMark = 'scry:history-snapshot-output'
let lastMarkedRun: string | null = null
let diagnosticsEnabled = false

export function hasProjectedOutput(page: SessionHistoryPage | null, runId: string): boolean {
  if (!page?.projection) return false
  const hasOutput = (items: TraceEvent[]): boolean => items.some((item) => item.runId === runId &&
    item.kind === 'model' && (item.stage === 'text' || item.stage === 'text_delta') && Boolean(item.text))
  const active = page.projection.activeRun
  return (active?.runId === runId && hasOutput(active.items)) ||
    page.turns.some((turn) => turn.runId === runId && hasOutput(turn.items))
}

export function markProjectedOutputReceipt(page: SessionHistoryPage | null, runId: string): void {
  if (!diagnosticsEnabled || lastMarkedRun === runId || !hasProjectedOutput(page, runId)) return
  performance.clearMarks(historyOutputMark)
  performance.mark(historyOutputMark, { detail: { runId } })
  lastMarkedRun = runId
}

export class RendererPerformanceAccumulator {
  private frameCount = 0
  private slowFrameCount = 0
  private maxFrameGapMs = 0
  private longTaskCount = 0
  private longTaskTotalMs = 0
  private longestLongTaskMs = 0

  recordFrame(gapMs: number): void {
    if (!Number.isFinite(gapMs) || gapMs < 0) return
    this.frameCount += 1
    if (gapMs > 50) this.slowFrameCount += 1
    this.maxFrameGapMs = Math.max(this.maxFrameGapMs, gapMs)
  }

  recordLongTask(durationMs: number): void {
    if (!Number.isFinite(durationMs) || durationMs < 0) return
    this.longTaskCount += 1
    this.longTaskTotalMs += durationMs
    this.longestLongTaskMs = Math.max(this.longestLongTaskMs, durationMs)
  }

  snapshotAndReset(windowMs: number): RendererPerformanceSample {
    const sample = {
      windowMs,
      frameCount: this.frameCount,
      slowFrameCount: this.slowFrameCount,
      maxFrameGapMs: Math.round(this.maxFrameGapMs * 10) / 10,
      longTaskCount: this.longTaskCount,
      longTaskTotalMs: Math.round(this.longTaskTotalMs * 10) / 10,
      longestLongTaskMs: Math.round(this.longestLongTaskMs * 10) / 10
    }
    this.frameCount = 0
    this.slowFrameCount = 0
    this.maxFrameGapMs = 0
    this.longTaskCount = 0
    this.longTaskTotalMs = 0
    this.longestLongTaskMs = 0
    return sample
  }
}

/** Install only after main enables local diagnostics. Hidden/suspended windows are not frame stalls. */
export function installRendererPerformanceMonitor(
  report: (sample: RendererPerformanceSample) => void,
  windowMs = 5_000
): () => void {
  diagnosticsEnabled = true
  const accumulator = new RendererPerformanceAccumulator()
  const frameIdleMs = 400
  const animationCheckMs = 250
  let stopped = false
  let lastFrame = performance.now()
  let windowStarted = lastFrame
  let lastActivity = document.visibilityState === 'visible' ? lastFrame : -Infinity
  let lastAnimationCheck = -Infinity
  let frameId = 0
  let timerId = 0
  let observer: PerformanceObserver | null = null
  let mutations: MutationObserver | null = null

  const hasRunningAnimations = (): boolean => {
    const getAnimations = (document as Document & { getAnimations?: () => Array<{ playState?: string }> }).getAnimations
    if (typeof getAnimations !== 'function') return false
    try {
      return getAnimations.call(document).some((animation) => animation.playState === 'running')
    } catch {
      return false
    }
  }

  const frame = (now: number): void => {
    frameId = 0
    if (stopped) return
    if (document.visibilityState === 'visible' && now - lastFrame <= 60_000) accumulator.recordFrame(now - lastFrame)
    lastFrame = now
    if (now - lastActivity > frameIdleMs && now - lastAnimationCheck >= animationCheckMs) {
      lastAnimationCheck = now
      if (hasRunningAnimations()) lastActivity = now
    }
    if (now - lastActivity > frameIdleMs) return
    frameId = requestAnimationFrame(frame)
  }

  const wakeFrames = (): void => {
    if (stopped || document.visibilityState !== 'visible') return
    lastActivity = performance.now()
    if (frameId === 0) {
      lastFrame = lastActivity
      frameId = requestAnimationFrame(frame)
    }
  }

  try {
    observer = new PerformanceObserver((list) => {
      if (document.visibilityState === 'visible') {
        for (const entry of list.getEntries()) accumulator.recordLongTask(entry.duration)
      }
    })
    observer.observe({ type: 'longtask', buffered: false })
  } catch {
    observer = null
  }

  try {
    mutations = new MutationObserver(wakeFrames)
    mutations.observe(document.documentElement, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-busy', 'aria-expanded', 'open', 'data-state', 'data-live']
    })
  } catch {
    mutations = null
  }

  const activityEvents = [
    'pointerdown', 'pointermove', 'keydown', 'wheel', 'scroll', 'touchstart',
    'animationstart', 'animationiteration', 'transitionrun'
  ] as const
  for (const event of activityEvents) window.addEventListener(event, wakeFrames, { capture: true, passive: true })

  const resetWindow = (): void => {
    if (frameId !== 0) {
      cancelAnimationFrame(frameId)
      frameId = 0
    }
    lastFrame = performance.now()
    lastActivity = document.visibilityState === 'visible' ? lastFrame : -Infinity
    lastAnimationCheck = -Infinity
    windowStarted = lastFrame
    accumulator.snapshotAndReset(1)
    if (lastActivity !== -Infinity) wakeFrames()
  }
  document.addEventListener('visibilitychange', resetWindow)
  timerId = window.setInterval(() => {
    const now = performance.now()
    const elapsed = Math.max(1, Math.round(now - windowStarted))
    const sample = accumulator.snapshotAndReset(elapsed)
    if (document.visibilityState === 'visible' && elapsed <= 60_000) {
      report({ ...sample, longTaskSupported: observer !== null })
    }
    windowStarted = now
  }, windowMs)
  if (document.visibilityState === 'visible') wakeFrames()

  return () => {
    diagnosticsEnabled = false
    lastMarkedRun = null
    performance.clearMarks(historyOutputMark)
    stopped = true
    if (frameId !== 0) cancelAnimationFrame(frameId)
    frameId = 0
    window.clearInterval(timerId)
    observer?.disconnect()
    mutations?.disconnect()
    for (const event of activityEvents) window.removeEventListener(event, wakeFrames, { capture: true })
    document.removeEventListener('visibilitychange', resetWindow)
  }
}
