/**
 * Rotom redacts prompt-derived labels as `[prompt redacted]` (also seen as
 * `[REDACTED]`, `«REDACTED»` or `«REDACTED PRIVATE KEY»`). Those tokens are
 * placeholders, not task names. Renderers drop them and use a safe public
 * title or a stable task fallback; they never try to recover the original
 * prompt, path or log text. Entries are stored after the normalization applied
 * by isRedactionPlaceholder, so surrounding quotes or brackets stay out.
 */
const REDACTION_PLACEHOLDERS = new Set([
  'prompt redacted',
  'redacted',
  'redacted private key',
  '已脱敏',
  '隐藏',
  '已隐藏'
])

export function isRedactionPlaceholder(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false
  const normalized = value
    .trim()
    .replace(/^[\s*_`~"'“”‘’«»\[\]()（）<>【】]+|[\s*_`~"'“”‘’«»\[\]()（）<>【】]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
  return REDACTION_PLACEHOLDERS.has(normalized)
}

/** First non-empty, non-placeholder title; otherwise the supplied fallback. */
export function visibleTitle(...candidates: Array<string | null | undefined>): string | undefined {
  for (const candidate of candidates) {
    const trimmed = typeof candidate === 'string' ? candidate.trim() : ''
    if (trimmed && !isRedactionPlaceholder(trimmed)) return trimmed
  }
  return undefined
}

const TASK_KIND_LABELS: Readonly<Record<string, string>> = {
  subagent: '子 Agent',
  command: '命令',
  workflow: 'Workflow',
  step: '步骤',
  agent: '子 Agent',
  task: '任务'
}

/** Short stable suffix of a task identity; carries no prompt, path or log text. */
export function taskIdentitySuffix(taskId: string | undefined): string | undefined {
  if (!taskId) return undefined
  const clean = taskId.replace(/[^a-zA-Z0-9]/g, '')
  if (!clean) return undefined
  return clean.slice(-6).toLowerCase()
}

/** Public title for a task whose Provider label is absent or a redaction placeholder. */
export function taskFallbackTitle(kind: string | undefined, taskId?: string): string {
  const label = kind && Object.prototype.hasOwnProperty.call(TASK_KIND_LABELS, kind)
    ? TASK_KIND_LABELS[kind] ?? '任务' : '任务'
  const suffix = taskIdentitySuffix(taskId)
  return suffix ? `${label} · ${suffix}` : `${label} · 未命名`
}

export function visibleTaskTitle(label: string | null | undefined, kind: string | undefined, taskId?: string): string {
  return visibleTitle(label) ?? taskFallbackTitle(kind, taskId)
}

const PATH_PREFIX = /^(?:file:\/{1,3}|~\/|[A-Za-z]:[\\/]|\\\\\?\\[A-Za-z]:[\\/]|\\\\[^\\/\s]+\\[^\\/\s]+|\/(?!\/))/i
const PATH_STOP = new Set(['`', '<', '>', '，', '。', '；', '：', ',', ';', ')', '）', ']', '】', '}', '"', '”', '」', '』'])
const QUOTE_CLOSE: Readonly<Record<string, string>> = { '"': '"', "'": "'", '`': '`', '“': '”', '‘': '’', '「': '」', '『': '』' }
const PATH_QUOTES = new Set([...Object.keys(QUOTE_CLOSE), ...Object.values(QUOTE_CLOSE)])
const PATH_BRACKETS: Readonly<Record<string, string>> = { '(': ')', '（': '）', '[': ']', '【': '】', '{': '}' }
const PATH_BRACKET_CLOSERS = new Set(Object.values(PATH_BRACKETS))
const PATH_PUNCTUATION = new Set([',', ';', '，', '；'])

function allowsPathStart(value: string, index: number): boolean {
  return index === 0 || !/[A-Za-z0-9_./-]/.test(value[index - 1]!)
}

function closingQuote(value: string, from: number, open: string): number {
  const close = QUOTE_CLOSE[open]
  for (let index = from; index < value.length; index++) {
    const char = value[index]!
    if (char === '\n' || char === '\r') return -1
    if (char !== close) continue
    if (close === "'" && index + 1 < value.length && /[A-Za-z0-9]/.test(value[index + 1]!) && value.indexOf(close, index + 1) >= 0) continue
    return index
  }
  return -1
}

const PATH_UNIT = /^(?:\([^()]*\)|（[^（）]*）|\[[^\[\]]*\]|【[^【】]*】|\{[^{}]*\}|[A-Za-z0-9._~@+'’-]+)$/
const PATH_WORD = /^[\p{L}\p{N}._~@+'’-]+$/u
const URL_TOKEN = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|\/\/)/
const PATH_EXTENSION = /\.[A-Za-z0-9]{1,12}$/

function hasPathExtension(token: string): boolean {
  const base = token.split(/[\\/]/).filter(Boolean).pop() ?? token
  return PATH_EXTENSION.test(base)
}

function isAttachedSegment(token: string): boolean {
  if (!PATH_EXTENSION.test(token)) return false
  if (token.startsWith('(')) return true
  if ((token.match(/\./g)?.length ?? 0) !== 1) return false
  return !/^v?\d+\.\d+$/i.test(token)
}

function pathRunEndsAfter(value: string, from: number): boolean {
  let next = from
  while (next < value.length && /\s/.test(value[next]!) && value[next] !== '\n' && value[next] !== '\r') next++
  if (next >= value.length || value[next] === '\n' || value[next] === '\r') return true
  const end = tokenEnd(value, next)
  if (end === next) return true
  const token = value.slice(next, end)
  return !PATH_UNIT.test(token) && !/[\\/]/.test(token) && !PATH_EXTENSION.test(token)
}

function tokenEnd(value: string, from: number): number {
  let end = from
  const brackets: string[] = []
  while (end < value.length) {
    const char = value[end]!
    if (char === '\n' || char === '\r') break
    if (PATH_QUOTES.has(char)) {
      if ((char === "'" || char === '’') && /[A-Za-z0-9]/.test(value[end + 1] ?? '')) {
        end++
        continue
      }
      break
    }
    const closer = PATH_BRACKETS[char]
    if (closer) {
      brackets.push(closer)
      end++
      continue
    }
    if (PATH_BRACKET_CLOSERS.has(char)) {
      if (brackets.length === 0) break
      if (brackets[brackets.length - 1] === char) brackets.pop()
      end++
      continue
    }
    if (/\s/.test(char)) {
      if (brackets.length === 0) break
      end++
      continue
    }
    if (brackets.length > 0 && PATH_PUNCTUATION.has(char)) {
      end++
      continue
    }
    if (PATH_STOP.has(char)) break
    if (char === ':' && colonEndsPath(value, end)) break
    end++
  }
  return end
}

/**
 * A space stays inside an unquoted path only when later tokens still reach path
 * material: a separator anywhere in the run, or a dotted segment attached right
 * after a path segment without a file extension. A trailing plain run belongs to
 * the path only when it did not follow a complete file name. Punctuation or a
 * balanced bracket group in the current name proves the continuation may span
 * several words before the extension; without that evidence a multi-word name
 * closes at a dotted final token, or at a dotted token after non-lowercase or
 * Unicode words, so a lowercase prose mention like `failed to open notes.md`
 * stays outside the path.
 */
function pathContinuationEnd(value: string, from: number, previousToken: string, allowMultiWord = false): { end: number; tokenStart: number } | null {
  const fileEnded = hasPathExtension(previousToken)
  let cursor = from
  let unitCount = 0
  let softCount = 0
  let unitEnd = -1
  let unitStart = -1
  let nameEvidence = false
  const plainResult = (): { end: number; tokenStart: number } | null =>
    !fileEnded && unitCount > 0 ? { end: unitEnd, tokenStart: unitStart } : null
  while (cursor < value.length) {
    const end = tokenEnd(value, cursor)
    if (end === cursor) return plainResult()
    const token = value.slice(cursor, end)
    if (PATH_PREFIX.test(token) || URL_TOKEN.test(token)) return plainResult()
    if (/[\\/]/.test(token)) return { end, tokenStart: cursor }
    if (PATH_EXTENSION.test(token)) {
      if (fileEnded || !isAttachedSegment(token)) return null
      return allowMultiWord || (unitCount === 0 && softCount === 0) ||
        nameEvidence || pathRunEndsAfter(value, end)
        ? { end, tokenStart: cursor } : null
    }
    if (!PATH_UNIT.test(token)) {
      if (!allowMultiWord) {
        if (fileEnded || !PATH_WORD.test(token)) return plainResult()
        softCount++
        nameEvidence = true
      }
    } else {
      unitCount++
      unitEnd = end
      unitStart = cursor
      if (/[A-Z]/.test(token)) nameEvidence = true
    }
    let next = end
    while (next < value.length && /\s/.test(value[next]!) && value[next] !== '\n' && value[next] !== '\r') next++
    if (next >= value.length || next === end || value[next] === '\n' || value[next] === '\r') return plainResult()
    cursor = next
  }
  return plainResult()
}

function colonEndsPath(value: string, index: number): boolean {
  const next = value[index + 1]
  return !next || /\s/.test(next) || PATH_STOP.has(next) || PATH_QUOTES.has(next)
}

function punctuationContinuation(value: string, index: number, previousToken: string): { end: number; tokenStart: number } | null {
  let cursor = index + 1
  if (cursor >= value.length) return null
  if (value[cursor] === '\n' || value[cursor] === '\r') return null
  if (/\s/.test(value[cursor]!)) {
    while (cursor < value.length && /\s/.test(value[cursor]!) && value[cursor] !== '\n' && value[cursor] !== '\r') cursor++
    if (cursor >= value.length || value[cursor] === '\n' || value[cursor] === '\r') return null
  }
  const first = value[cursor]!
  if (PATH_QUOTES.has(first) || PATH_STOP.has(first) || PATH_BRACKET_CLOSERS.has(first) || first === ':') return null
  return pathContinuationEnd(value, cursor, previousToken, true)
}

function scanUnquotedPath(value: string, from: number): number {
  let index = from
  let lastTokenStart = from
  let evidence = false
  const brackets: string[] = []
  while (index < value.length) {
    const char = value[index]!
    if (char === '\n' || char === '\r') break
    const closer = PATH_BRACKETS[char]
    if (closer) {
      brackets.push(closer)
      index++
      continue
    }
    if (PATH_BRACKET_CLOSERS.has(char)) {
      if (brackets.length === 0) break
      if (brackets[brackets.length - 1] === char) {
        brackets.pop()
        evidence = true
      }
      index++
      continue
    }
    if ((char === '/' || char === '\\') && brackets.length === 0) {
      evidence = false
      index++
      continue
    }
    if (char === ':' && colonEndsPath(value, index)) break
    if (PATH_PUNCTUATION.has(char)) {
      if (brackets.length > 0) {
        index++
        continue
      }
      const continuation = punctuationContinuation(value, index, value.slice(lastTokenStart, index).replace(/[,;，；]+$/, ''))
      if (!continuation) break
      evidence = !/[\\/]/.test(value.slice(index, continuation.end))
      index = continuation.end
      lastTokenStart = continuation.tokenStart
      continue
    }
    if (PATH_STOP.has(char)) break
    if (char === "'" || char === '’') {
      const next = value[index + 1]
      if (!next || !/[A-Za-z0-9]/.test(next)) break
    } else if (/\s/.test(char)) {
      if (brackets.length > 0) {
        index++
        continue
      }
      let next = index
      while (next < value.length && /\s/.test(value[next]!) && value[next] !== '\n' && value[next] !== '\r') next++
      const previousToken = value.slice(lastTokenStart, index).replace(/[,;，；]+$/, '')
      const continuation = pathContinuationEnd(value, next, previousToken, evidence)
      if (!continuation) break
      if (evidence && /[\\/]/.test(value.slice(continuation.tokenStart, continuation.end))) evidence = false
      index = continuation.end
      lastTokenStart = continuation.tokenStart
      continue
    }
    index++
  }
  return index
}

function filesystemPathLabel(token: string): string {
  const uri = /^file:/i.test(token)
  let path = token.replace(/^file:\/{1,3}/i, '')
  if (uri) path = path.split(/[?#]/, 1)[0]!
  let base = path.split(/[\\/]/).filter(Boolean).pop() ?? ''
  if (uri && base.includes('%')) {
    try {
      base = decodeURIComponent(base)
    } catch {
      // Keep the raw file name when the URI contains a malformed escape.
    }
  }
  const label = base.length > 48 ? `${base.slice(0, 47)}…` : base
  return label ? `本地文件「${label}」` : '本地路径'
}

/**
 * Remove absolute filesystem paths from user-facing notices and errors while
 * keeping enough identity to tell items apart (the final path component).
 * URLs and relative path fragments are left untouched.
 */
export function hideFilesystemPaths(value: string): string {
  let result = ''
  let index = 0
  while (index < value.length) {
    const prefix = allowsPathStart(value, index) ? PATH_PREFIX.exec(value.slice(index)) : null
    if (prefix) {
      const prefixEnd = index + prefix[0].length
      const open = index > 0 ? value[index - 1]! : ''
      const close = open && Object.prototype.hasOwnProperty.call(QUOTE_CLOSE, open)
        ? closingQuote(value, prefixEnd, open) : -1
      const end = close > prefixEnd ? close : scanUnquotedPath(value, prefixEnd)
      if (end > prefixEnd) {
        const replaceQuotes = close === end && (open === '「' || open === '『')
        if (replaceQuotes) result = result.slice(0, -1)
        result += filesystemPathLabel(value.slice(index, end))
        index = replaceQuotes ? end + 1 : end
        continue
      }
    }
    result += value[index]
    index++
  }
  return result
}
