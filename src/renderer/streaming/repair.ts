const FENCE_LINE = /^ {0,3}(`{3,}|~{3,})(.*)$/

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

/** Close the fence so the parser sees a block; the line being written stays visible. */
function closeFence(lines: string[], fence: FenceState): string[] {
  return [...lines, fence.marker.repeat(fence.length)]
}

/** Only a dangling marker run is hidden; a single `~` is the author's own text. */
function stripTrailingMarker(value: string): string {
  return value.replace(/(?:\*\*|`|~~)+$/, '')
}

function countUnescaped(value: string, pattern: RegExp): number {
  return value.replace(/\\([*`~])/g, '').match(pattern)?.length ?? 0
}

/** Inside a code span a `*` is content, so only the prose part can hold a delimiter. */
function countOutsideCode(value: string, pattern: RegExp): number {
  return countUnescaped(value.replace(/`[^`]*`/g, ''), pattern)
}

/** Treat an unclosed emphasis or code run as closed so its text does not flash as literal markers. */
function closeInlineRuns(value: string): string {
  let text = stripTrailingMarker(value)
  if (countUnescaped(text, /`/g) % 2 === 1) text += '`'
  // 单个 `*` 多是通配或乘法；补一个星号会把后面的正文变成斜体。
  if (countOutsideCode(text, /\*\*/g) % 2 === 1) text += '**'
  return text
}

function hideIncompleteTable(value: string): string {
  const lines = value.split('\n')
  let start = lines.length - 1
  while (start > 0 && lines[start - 1].trim() !== '') start--
  const block = lines.slice(start)
  const header = block[0]
  if (!header?.includes('|')) return value
  const delimiter = block[1]
  if (delimiter !== undefined && completeTableHeader(header, delimiter)) return value
  // 表头已经写出来就留着：整行消失再回来，比晚一点变表格更刺眼。
  return lines.slice(0, start + 1).join('\n')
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