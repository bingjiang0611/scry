type FrameHandler = (now: number) => void
type TickHandler = (tick: number) => void

const frames = new Set<FrameHandler>()
const tickers = new Map<TickHandler, { interval: number; last: number }>()
let request: number | null = null

function pump(now: number): void {
  request = null
  for (const [handler, state] of tickers) {
    if (now - state.last < state.interval) continue
    state.last = now
    handler(now)
  }
  for (const handler of frames) handler(now)
  // 帧内有人新订阅时 ensure() 已经排好下一帧，这里不能把那个 id 覆盖成孤儿。
  if ((frames.size > 0 || tickers.size > 0) && request == null) request = requestAnimationFrame(pump)
}

function ensure(): void {
  if (request == null) request = requestAnimationFrame(pump)
}

function stopIfIdle(): void {
  if (request != null && frames.size === 0 && tickers.size === 0) {
    cancelAnimationFrame(request)
    request = null
  }
}

/** One animation-frame loop for the page; it stops when the last subscriber leaves. */
export function onFrame(handler: FrameHandler): () => void {
  frames.add(handler)
  ensure()
  return () => {
    frames.delete(handler)
    stopIfIdle()
  }
}

/** Repeated callback at `interval` ms, driven by the same loop (Decode stand-ins). */
export function onTick(handler: TickHandler, interval: number): () => void {
  tickers.set(handler, { interval, last: performance.now() })
  ensure()
  return () => {
    tickers.delete(handler)
    stopIfIdle()
  }
}