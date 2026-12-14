const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const PARTIAL_DELIMITER_ROW = /^ {0,3}[\s:|-]*$/

function tableCells(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim())
}

/** GFM needs the delimiter row to have one cell per header cell; until then it is prose. */
function completeTableHeader(header: string, delimiter: string): boolean {
  const columns = tableCells(header)
  const row = tableCells(delimiter)
  return row.length === columns.length && row.every((cell) => /^:?-+:?$/.test(cell))
}

interface FenceState {
  marker: string
  length: number
}

function openFenceAtEnd(lines: readonly string[]): FenceState | null {
  let fence: FenceState | null = null
  for (const line of lines) {
    const match = FENCE_LINE.exec(line)
    if (fence) {
      if (match && match[1][0] === fence.marker && match[1].length >= fence.length && !match[2].trim()) fence = null
      continue
    }
    if (match && (match[1][0] === '~' || !match[2].includes('`'))) {
      fence = { marker: match[1][0], length: match[1].length }
    }
  }
  return fence
}

/** Drop the half-written last code line and close the fence so the parser sees a block. */
function closeFence(lines: string[], fence: FenceState): string[] {
  const body = [...lines]
  if (body.length > 0 && body[body.length - 1].trim() !== '') body.pop()
  body.push(fence.marker.repeat(fence.length))
  return body
}

function stripTrailingMarker(value: string): string {
  return value.replace(/[*~`]{1,3}$/, '')
}

function countSingles(value: string, pattern: RegExp): number {
  return value.match(pattern)?.length ?? 0
}

/** Treat an unclosed emphasis or code run as closed so its text does not flash as literal markers. */
function closeInlineRuns(value: string): string {
  let text = stripTrailingMarker(value)
  if (countSingles(text, /`/g) % 2 === 1) text += '`'
  if (countSingles(text, /\*\*/g) % 2 === 1) text += '**'
  if (countSingles(text, /(?<!\*)\*(?!\*)/g) % 2 === 1) text += '*'
  return text
}

function hideIncompleteTable(value: string): string {
  const lines = value.split('\n')
  let start = lines.length - 1
  while (start > 0 && lines[start - 1].trim() !== '') start--
  const block = lines.slice(start)
  const header = block[0]
  if (!header?.trimStart().startsWith('|') && !header?.includes('|')) return value
  const delimiter = block[1]
  if (delimiter !== undefined && completeTableHeader(header, delimiter)) return value
  const writingDelimiter = delimiter !== undefined && delimiter.includes('-') && PARTIAL_DELIMITER_ROW.test(delimiter)
  if (block.length > 1 && !writingDelimiter) return value
  return lines.slice(0, start).join('\n')
}

/**
 * Streaming repair: what the parser sees must be closed enough to render, while the
 * settled answer (streaming=false) keeps the authoritative source untouched.
 */
export function repairStreamingMarkdown(source: string): string {
  if (!source) return source
  const lines = source.split('\n')
  const fence = openFenceAtEnd(lines)
  if (fence) return closeFence(lines, fence).join('\n')
  // 行内补全只碰最后一个闭合围栏之后的正文：围栏里的 ``` 是内容，不是标记。
  let lastClosed = -1
  let open: FenceState | null = null
  lines.forEach((line, index) => {
    const match = FENCE_LINE.exec(line)
    if (!open) {
      if (match && (match[1][0] === '~' || !match[2].includes('`'))) {
        open = { marker: match[1][0], length: match[1].length }
      }
      return
    }
    if (match && match[1][0] === open.marker && match[1].length >= open.length && !match[2].trim()) {
      open = null
      lastClosed = index
    }
  })
  const head = lines.slice(0, lastClosed + 1).join('\n')
  const tail = hideIncompleteTable(closeInlineRuns(lines.slice(lastClosed + 1).join('\n')))
  if (lastClosed < 0) return tail
  return tail ? `${head}\n${tail}` : head
}