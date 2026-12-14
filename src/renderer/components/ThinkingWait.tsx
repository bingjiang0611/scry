import { useEffect, useRef, useState } from 'react'
import { onFrame } from '../streaming/live-loop'

const UNITS = 64
const RADIUS = 26
const TRAIL = 1.6
const SPEED = 2
const STILL_HEAD = 0.9

function readInk(canvas: HTMLCanvasElement): string {
  const style = getComputedStyle(canvas)
  return style.getPropertyValue('--fg').trim() || style.color
}

function drawRose(canvas: HTMLCanvasElement, size: number, head: number, ink: string): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 3)
  const pixels = Math.max(1, Math.round(size * dpr))
  if (canvas.width !== pixels) {
    canvas.width = pixels
    canvas.height = pixels
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(1, 0, 0, 1, 0, 0)
  ctx.clearRect(0, 0, pixels, pixels)
  const scale = pixels / UNITS
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  ctx.strokeStyle = ink
  ctx.lineCap = 'round'
  const point = (theta: number): [number, number] => {
    const radius = Math.cos(3 * theta) * RADIUS
    return [UNITS / 2 + radius * Math.cos(theta), UNITS / 2 + radius * Math.sin(theta)]
  }
  ctx.globalAlpha = 0.18
  ctx.lineWidth = 2.4
  ctx.beginPath()
  for (let step = 0; step <= 180; step += 1) {
    const [x, y] = point((step / 180) * Math.PI * 2)
    if (step === 0) ctx.moveTo(x, y)
    else ctx.lineTo(x, y)
  }
  ctx.stroke()
  const steps = 26
  for (let index = 1; index <= steps; index += 1) {
    const s = index / steps
    const [x0, y0] = point(head - TRAIL * (1 - (index - 1) / steps))
    const [x1, y1] = point(head - TRAIL * (1 - index / steps))
    ctx.globalAlpha = Math.pow(s, 1.8)
    ctx.lineWidth = 0.4 + 7 * Math.pow(s, 0.9)
    ctx.beginPath()
    ctx.moveTo(x0, y0)
    ctx.lineTo(x1, y1)
    ctx.stroke()
  }
  ctx.globalAlpha = 1
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(() => typeof window !== 'undefined'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)')
    const update = (): void => setReduced(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return reduced
}

function Rose({ animate }: { animate: boolean }) {
  const canvas = useRef<HTMLCanvasElement | null>(null)
  const reduced = usePrefersReducedMotion()
  useEffect(() => {
    const node = canvas.current
    if (!node) return
    const size = node.clientWidth || 18
    const ink = readInk(node)
    if (!animate || reduced) {
      drawRose(node, size, STILL_HEAD, ink)
      return
    }
    let head = 0
    let last = performance.now()
    return onFrame((now) => {
      head += Math.min(0.05, (now - last) / 1000) * SPEED
      last = now
      drawRose(node, size, head, ink)
    })
  }, [animate, reduced])
  return <canvas ref={canvas} className="thinking-wait-rose" aria-hidden="true" />
}

/**
 * The wait before the first chunk: the answer's own placeholder, not a generic spinner.
 * Nothing appears for the first 300ms, so a fast first chunk never shows it.
 */
export const WAIT_ARM_MS = 300
export const WAIT_EXIT_MS = 200

export type WaitView = 'in' | 'out' | null

/** Nothing inside the first 300ms, so a fast first chunk never flashes the wait. */
export function thinkingWaitView(waiting: boolean, armed: boolean, leaving: boolean): WaitView {
  if (!armed) return null
  if (waiting) return 'in'
  return leaving ? 'out' : null
}

export function ThinkingWait({ waiting, label }: { waiting: boolean; label: string }) {
  const [armed, setArmed] = useState(false)
  const [leaving, setLeaving] = useState(false)

  useEffect(() => {
    if (!waiting) return
    const timer = window.setTimeout(() => setArmed(true), WAIT_ARM_MS)
    return () => window.clearTimeout(timer)
  }, [waiting])

  useEffect(() => {
    if (waiting || !armed) return
    setLeaving(true)
    const timer = window.setTimeout(() => {
      setArmed(false)
      setLeaving(false)
    }, WAIT_EXIT_MS)
    return () => window.clearTimeout(timer)
  }, [waiting, armed])

  const view = thinkingWaitView(waiting, armed, leaving)
  if (!view) return null
  return (
    <div className="thinking-wait" data-phase={view} role="status">
      <Rose animate={view === 'in'} />
      <span className="thinking-wait-label" data-label={label}>{label}</span>
    </div>
  )
}