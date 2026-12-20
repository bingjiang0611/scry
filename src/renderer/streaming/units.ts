export type StreamUnitKind = 'letter' | 'word' | 'phrase'

export interface StreamUnit {
  readonly start: number
  readonly text: string
}

const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
// 中日韩正文没有词边界：一个字一个单元，句读跟着前一个字，避免标点单独成段跳一下。
const CJK_CLOSER = /[，。、；：！？）」』】》〉…·,.;:!?)\]}"'%°]/
const PHRASE_END = /[,.!?;:，。！？；：、]/
const WHITESPACE = /\s/

function codePointLength(text: string, index: number): number {
  return (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1
}

/** Unit end at `index`, or null while the boundary that closes it has not arrived yet. */
function unitEnd(text: string, index: number, kind: StreamUnitKind): number | null {
  if (kind === 'letter') return index + codePointLength(text, index)
  const size = codePointLength(text, index)
  const char = text.slice(index, index + size)
  if (kind === 'word' && CJK.test(char)) {
    let end = index + size
    while (end < text.length) {
      const nextSize = codePointLength(text, end)
      const next = text.slice(end, end + nextSize)
      if (CJK.test(next) || !CJK_CLOSER.test(next)) break
      end += nextSize
    }
    return end
  }
  let cursor = index
  while (cursor < text.length) {
    const nextSize = codePointLength(text, cursor)
    const next = text.slice(cursor, cursor + nextSize)
    const closes = kind === 'word' ? WHITESPACE.test(next) : PHRASE_END.test(next)
    if (closes) {
      let end = cursor + nextSize
      if (kind === 'phrase') {
        while (end < text.length && PHRASE_END.test(text.slice(end, end + codePointLength(text, end)))) {
          end += codePointLength(text, end)
        }
      }
      return end
    }
    cursor += nextSize
  }
  return null
}

/**
 * Contiguous units of `text`, so the revealed prefix is always a plain slice.
 * `flush` releases the trailing unit whose closing boundary has not arrived yet
 * (stream ended, or the text is already fully rendered).
 */
export function* iterStreamUnits(text: string, kind: StreamUnitKind, flush = false, startIndex = 0): Generator<StreamUnit> {
  let index = startIndex
  while (index < text.length) {
    const boundary = unitEnd(text, index, kind)
    if (boundary === null) {
      if (flush) yield { start: index, text: text.slice(index) }
      return
    }
    let end = boundary
    while (end < text.length && WHITESPACE.test(text[end])) end += 1
    yield { start: index, text: text.slice(index, end) }
    index = end
  }
}

export function streamUnits(text: string, kind: StreamUnitKind, flush = false): StreamUnit[] {
  return [...iterStreamUnits(text, kind, flush)]
}