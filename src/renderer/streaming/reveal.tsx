import { Children, cloneElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { streamUnits, type StreamUnitKind } from './units'

export interface RevealSpec {
  kind: StreamUnitKind
  effect: 'blur' | 'decode'
  /** Text already on screen when this answer started streaming: never replays. */
  animateFrom: number
}

export const DECODE_TAIL = 7
export const DECODE_FLICKER_MS = 55

const WIDE_STAND_INS = 'acenorsuvxz0235689=+*'
// 窄字形只用窄替身，替身与真实字母同宽时才不会挤到邻居。
const NARROW_STAND_INS = "il1!:;|.'()[],-\""
const CJK_STAND_INS = '的一是不了在人有我他这为之大来以个中上们到说国和地也子时道出而要于就下得可你年生'

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

function standInSet(real: string): string {
  if (CJK.test(real)) return CJK_STAND_INS
  return NARROW_STAND_INS.includes(real) ? NARROW_STAND_INS : WIDE_STAND_INS
}

function mix(seed: number): number {
  let x = seed | 0
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b)
  x = Math.imul(x ^ (x >>> 16), 0x45d9f3b)
  return (x ^ (x >>> 16)) >>> 0
}

/** Same position and tick always give the same stand-in, so a re-render cannot flicker it. */
export function decodeStandIn(real: string, position: number, tick: number): string {
  const set = standInSet(real)
  return set[mix(Math.imul(position + 1, 2654435761) + Math.imul(tick + 1, 40503)) % set.length] ?? set[0]
}

/** Faint, pink at the front and bluer behind: t = 0 at the front, 1 at the tail end. */
export function decodeTint(remaining: number): { color: string; opacity: number } {
  const t = Math.min(1, Math.max(0, remaining / DECODE_TAIL))
  const hue = 300 + 120 * (0.5 - t)
  return { color: `oklch(0.62 0.21 ${hue.toFixed(1)})`, opacity: 0.55 * (0.55 + 0.45 * t) }
}

interface Walk {
  n: number
}

function revealString(value: string, spec: RevealSpec, total: number, base: number, walk: Walk): ReactNode[] {
  return streamUnits(value, spec.kind, true).map((unit) => {
    const ordinal = walk.n
    walk.n += unit.text.length
    if (base + ordinal + unit.text.length <= spec.animateFrom) return unit.text
    if (spec.effect === 'decode') {
      // 正文不知道整段长度：用本元素自己的长度算尾巴，decode 才不会对正文失效。
      const limit = Number.isFinite(total) ? total : value.length
      const remaining = limit - ordinal - unit.text.length
      // 只有尾巴上的几个字母值得包一层；其余保持纯文本，DOM 不会随代码块长度膨胀。
      if (remaining >= DECODE_TAIL) return unit.text
      return <DecodedLetter key={ordinal} text={unit.text} position={ordinal} remaining={remaining} />
    }
    return <span key={ordinal} className="stream-word">{unit.text}</span>
  })
}

function DecodedLetter({ text, position, remaining }: { text: string; position: number; remaining: number }) {
  const tint = decodeTint(remaining)
  return (
    <span className="stream-letter stream-decode" data-real={text} data-pos={position}>
      {text}
      <span className="decode-ghost" aria-hidden="true" data-glyph={decodeStandIn(text, position, 0)}
        style={{ color: tint.color, opacity: tint.opacity }} />
    </span>
  )
}

function walkChildren(children: ReactNode, spec: RevealSpec, total: number, base: number, walk: Walk): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child === 'string') return revealString(child, spec, total, base, walk)
    if (typeof child === 'number') return revealString(String(child), spec, total, base, walk)
    if (!isValidElement<{ children?: ReactNode; className?: string }>(child) || child.props.children == null) return child
    const className = typeof child.props.className === 'string' ? child.props.className : ''
    if (className.includes('stream-word') || className.includes('stream-letter')) return child
    const tagName = typeof child.type === 'string' ? child.type : undefined
    if (tagName && ['code', 'pre', 'kbd', 'samp'].includes(tagName)) return child
    return cloneElement(child as ReactElement<{ children?: ReactNode }>, undefined,
      walkChildren(child.props.children, spec, total, base, walk))
  })
}

/**
 * Wrap freshly revealed text in units; text before `animateFrom` (an answer offset,
 * `base` being this element's own start) stays plain, so a remount never replays.
 * `total` is the element's letter count; pass Infinity to keep letters settled.
 */
export function revealChildren(children: ReactNode, spec: RevealSpec, total: number, base = 0): ReactNode {
  return walkChildren(children, spec, total, base, { n: 0 })
}