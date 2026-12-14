import { useEffect, useRef, useState } from 'react'
import Markdown from '../components/MarkdownImpl'
import { STREAM_COPY } from '../constants/copy'
import { onTick } from './live-loop'
import { DECODE_FLICKER_MS, decodeStandIn } from './reveal'
import { usePacedText } from './usePacedText'
import type { StreamUnitKind } from './units'

/** An answer already this long at mount is a mid-stream attach: show it, pace what follows. */
export const MID_STREAM_ATTACH = 2_000

export function streamStartOffset(active: boolean, textLength: number): number {
  return active && textLength > MID_STREAM_ATTACH ? textLength : 0
}

/**
 * Paced streamed answer. Arrival and display are separate: the hook holds the text
 * back, Markdown keeps its own sampling cadence, and only births animate.
 */
export function StreamingAnswer({ text, active, kind = 'word', effect = 'blur', announce = true }: {
  text: string
  active: boolean
  kind?: StreamUnitKind
  effect?: 'blur' | 'decode'
  /** 只有主回答的完成值得播报；思考段和子 agent 段各自播报会误导。 */
  announce?: boolean
}) {
  const [animateFrom] = useState(() => streamStartOffset(active, text.length))
  const paced = usePacedText(text, active, kind)
  const [announcement, setAnnouncement] = useState('')
  const wasActive = useRef(active)

  useEffect(() => {
    if (!announce) return
    if (wasActive.current && !active && text.trim()) setAnnouncement(STREAM_COPY.answerReady)
    wasActive.current = active
  }, [active, text, announce])

  useEffect(() => {
    if (!active) return
    return onTick((tick) => {
      for (const host of document.querySelectorAll<HTMLElement>('.stream-decode')) {
        const real = host.dataset.real
        const ghost = host.querySelector<HTMLElement>('.decode-ghost')
        if (!ghost || !real) continue
        ghost.dataset.glyph = decodeStandIn(real, Number(host.dataset.pos ?? 0), tick)
      }
    }, DECODE_FLICKER_MS)
  }, [active, effect])

  return (
    <>
      <Markdown streaming={active} reveal={active ? { kind, effect, animateFrom } : undefined}>
        {active ? paced : text}
      </Markdown>
      <span className="visually-hidden" role="status">{announcement}</span>
    </>
  )
}