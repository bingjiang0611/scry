/** `read` mints one item id per (session, seq); continuation requires both halves to match. */
export function sessionItemId(sessionKey: string, seq: number): string {
  return `${sessionKey}:${seq}`
}

export function parseItemId(itemId: string, sessionKey: string): number | undefined {
  const prefix = `${sessionKey}:`
  if (!itemId.startsWith(prefix)) return undefined
  const raw = itemId.slice(prefix.length)
  if (!/^\d+$/.test(raw)) return undefined
  const seq = Number(raw)
  return Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined
}

/** Slices on character boundaries without splitting a surrogate pair. */
export function sliceItemText(
  text: string,
  offset: number,
  maxChars: number
): { text: string; nextTextOffset: number | null } {
  if (offset >= text.length) return { text: '', nextTextOffset: null }
  let end = Math.min(text.length, offset + maxChars)
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text.charAt(end))) end -= 1
  if (end <= offset) end = Math.min(text.length, offset + 1)
  return { text: text.slice(offset, end), nextTextOffset: end < text.length ? end : null }
}
