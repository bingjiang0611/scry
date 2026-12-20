import { useEffect, useRef, useState } from 'react'
import { onFrame } from './live-loop'
import { paceStep, STREAM_SPEED } from './pace'
import { iterStreamUnits, type StreamUnitKind } from './units'

/**
 * The text currently on screen. Whole units leave the buffer at the paced rate;
 * the buffer stays about 0.4s behind what has arrived. The frame loop runs only while
 * text is still waiting, and re-arms on the next arrival.
 */
export function usePacedText(text: string, active: boolean, kind: StreamUnitKind): string {
  // 挂载时已有的文本立即显示：首帧不能空白，静态渲染也要看到正文。
  const [shown, setShown] = useState(text)
  const textRef = useRef(text)
  textRef.current = text
  const shownRef = useRef(shown)
  shownRef.current = shown
  // 速率与额度跨 delta 保留：每来一段就重挂帧，不能让速度从头上重来。
  const rateRef = useRef(STREAM_SPEED)
  const budgetRef = useRef(0)
  const lastRef = useRef(0)

  useEffect(() => {
    if (!active) return
    let release: (() => void) | null = null
    const drain = (): void => {
      release?.()
      release = null
    }
    lastRef.current = performance.now()
    release = onFrame((now) => {
      const full = textRef.current
      const current = shownRef.current
      if (!full.startsWith(current)) {
        shownRef.current = full
        setShown(full)
        rateRef.current = STREAM_SPEED
        budgetRef.current = 0
        return
      }
      if (full.length === current.length) {
        drain()
        return
      }
      const dt = Math.min(0.05, Math.max(0.001, (now - lastRef.current) / 1000))
      lastRef.current = now
      const step = paceStep(rateRef.current, full.length - current.length, dt)
      rateRef.current = step.rate
      budgetRef.current += step.take
      let take = 0
      for (const unit of iterStreamUnits(full, kind, false, current.length)) {
        if (budgetRef.current < unit.text.length) break
        budgetRef.current -= unit.text.length
        take += unit.text.length
      }
      if (take === 0) return
      shownRef.current = full.slice(0, current.length + take)
      setShown(shownRef.current)
      if (shownRef.current.length === full.length) drain()
    })
    return drain
  }, [active, kind, text])

  return active ? shown : text
}