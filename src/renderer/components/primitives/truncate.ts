/**
 * Where a cut keeps its value. For identifiers, file names, paths and addresses the
 * tail is what tells two values apart, so a middle cut keeps it whole and lets the
 * head clip instead. Every function here counts grapheme clusters, never bytes, so a
 * cut never lands inside an emoji sequence or a combining mark.
 */

export type MiddleSplit = { head: string; tail: string }

const TAIL_MAX = 16
const TAIL_MIN = 4
/** Below twice the tail floor there is nothing worth splitting. */
const TOO_SHORT = TAIL_MIN * 2

type GraphemeSegmenter = { segment(input: string): Iterable<{ segment: string }> }

const Segmenter = (Intl as unknown as {
  Segmenter?: new (locale?: string, options?: { granularity: 'grapheme' }) => GraphemeSegmenter
}).Segmenter

const segmenter = Segmenter ? new Segmenter(undefined, { granularity: 'grapheme' }) : null

export function graphemes(text: string): string[] {
  if (!segmenter) return Array.from(text)
  return Array.from(segmenter.segment(text), (part) => part.segment)
}

export function graphemeLength(text: string): number {
  return graphemes(text).length
}

/** A group starts at one of these; whole groups are kept or dropped together. */
const GROUP_BOUNDARY = /(?=[-_:·])/
const EXTENSION = /(\.[A-Za-z0-9]{1,6})$/

/** The last path segments, or an email's domain: the part that identifies the value. */
function structuralTail(text: string): string | null {
  const slash = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'))
  if (slash >= 0) {
    const before = text.slice(0, slash)
    const previous = Math.max(before.lastIndexOf('/'), before.lastIndexOf('\\'))
    return previous >= 0 ? text.slice(previous + 1) : text.slice(slash + 1)
  }
  const at = text.lastIndexOf('@')
  if (at > 0) return text.slice(at)
  return null
}

/** The last two groups plus the extension: a version and a file type survive together. */
function groupTail(text: string): string | null {
  const extension = EXTENSION.exec(text)?.[1] ?? ''
  const base = extension ? text.slice(0, text.length - extension.length) : text
  const groups = base.split(GROUP_BOUNDARY)
  if (groups.length < 2) return null
  return `${groups.slice(-2).join('')}${extension}`
}

/** Drops leading whole groups until the tail fits; never splits a group. */
function capTail(tail: string, maxTail: number): string {
  let groups = tail.split(GROUP_BOUNDARY)
  while (groups.length > 1 && graphemeLength(groups.join('')) > maxTail) groups = groups.slice(1)
  return groups.join('')
}

/**
 * Splits `text` into a head that layout may clip and a tail that must stay whole.
 * Returns an empty tail when the value is short enough to render as it is.
 */
export function splitMiddle(text: string, maxTail = TAIL_MAX): MiddleSplit {
  const total = graphemeLength(text)
  if (total <= TOO_SHORT) return { head: text, tail: '' }
  const candidate = structuralTail(text) ?? groupTail(text) ?? graphemes(text).slice(-maxTail).join('')
  const tail = capTail(candidate, maxTail)
  if (!tail || graphemeLength(tail) >= total) return { head: text, tail: '' }
  return { head: text.slice(0, text.length - tail.length), tail }
}

/** A middle cut as a string, for values that never reach layout (logs, labels, receipts). */
export function middleTruncate(text: string, max: number): string {
  const parts = graphemes(text)
  if (parts.length <= max) return text
  const { tail } = splitMiddle(text, Math.max(TAIL_MIN, Math.floor(max / 3)))
  const tailParts = tail ? graphemes(tail) : parts.slice(-1)
  const headBudget = Math.max(1, max - tailParts.length - 1)
  return `${parts.slice(0, headBudget).join('')}…${tailParts.join('')}`
}

/** An end cut as a string, for text whose start is what identifies it. */
export function endTruncate(text: string, max: number): string {
  if (text.length <= max) return text
  const parts = graphemes(text)
  if (parts.length <= max) return text
  return `${parts.slice(0, Math.max(1, max - 1)).join('')}…`
}
