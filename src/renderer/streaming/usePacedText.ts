import { useEffect, useRef, useState } from 'react'
import { onFrame } from './live-loop'
import { paceStep, STREAM_SPEED } from './pace'
import { streamUnits, type StreamUnitKind } from './units'

/**
 * The text currently on screen. Whole units leave the buffer at the paced rate;
 * the buffer stays about 0.4s behind what has arrived, and the page keeps one
 * animation-frame loop only while text is still arriving.
 */
export function usePacedText(text: string, active: boolean, kind: StreamUnitKind): string {
  // 挂载时已有的文本立即显示：首帧不能空白，静态渲染也要看到正文。
  const [shown, setShown] = useState(text)
  const textRef = useRef(text)
  textRef.current = text
  const shownRef = useRef(shown)
  shownRef.current = shown

  useEffect(() => {
    if (!active) return
    let rate = STREAM_SPEED
    let budget = 0
    let last = performance.now()
    return onFrame((now) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000))
      last = now
      const full = textRef.current
      if (!full.startsWith(shownRef.current)) {
        shownRef.current = full
        setShown(full)
        rate = STREAM_SPEED
        budget = 0
        return
      }
      if (full.length === shownRef.current.length) return
      const step = paceStep(rate, full.length - shownRef.current.length, dt)
      rate = step.rate
      budget += step.take
      let take = 0
      for (const unit of streamUnits(full.slice(shownRef.current.length), kind)) {
        if (budget < unit.text.length) break
        budget -= unit.text.length
        take += unit.text.length
      }
      if (take === 0) return
      shownRef.current = full.slice(0, shownRef.current.length + take)
      setShown(shownRef.current)
    })
  }, [active, kind])

  return active ? shown : text
}