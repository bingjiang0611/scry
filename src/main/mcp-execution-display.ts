import { createHash, createHmac, randomBytes } from 'node:crypto'
import { stableJson } from './mcp-execution-trust'

export function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12)
}

const REDACTION_DIGEST_KEY = randomBytes(32)
export const DETAIL_COLUMNS = 84
export const TARGET_LINES_PER_PAGE = 18

export function redactionDigest(value: string): string {
  return createHmac('sha256', REDACTION_DIGEST_KEY).update(value).digest('hex').slice(0, 10)
}

export function summarizedUrl(value: string, maxWidth: number, targetDigest: string): string {
  try {
    const url = new URL(value)
    const origin = `${url.protocol}//${url.host}`
    const hasRouteDetails = Boolean(url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    const route = ` · ${hasRouteDetails ? '路由' : '配置'}#${targetDigest}`
    const originWidth = Math.max(1, maxWidth - displayWidth(route))
    return `${compactIdentity(origin, originWidth)}${route}`
  } catch {
    return compactIdentity(`<无效 URL#${targetDigest}>`, maxWidth)
  }
}

export function singleLine(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f]|\p{Default_Ignorable_Code_Point}/gu, (char) =>
      `\\u{${char.codePointAt(0)!.toString(16).padStart(4, '0')}}`
    )
    .replace(/\s+/g, ' ')
    .trim()
}

export function displayWidth(value: string): number {
  return [...value].reduce((width, char) => width + (char.codePointAt(0)! > 0x7f ? 2 : 1), 0)
}

function sliceStartByWidth(value: string, maxWidth: number): string {
  let width = 0
  let result = ''
  for (const char of value) {
    const next = char.codePointAt(0)! > 0x7f ? 2 : 1
    if (width + next > maxWidth) break
    result += char
    width += next
  }
  return result
}

function sliceEndByWidth(value: string, maxWidth: number): string {
  let width = 0
  let result = ''
  for (const char of [...value].reverse()) {
    const next = char.codePointAt(0)! > 0x7f ? 2 : 1
    if (width + next > maxWidth) break
    result = char + result
    width += next
  }
  return result
}

export function compactIdentity(value: string, maxWidth: number): string {
  const compact = singleLine(value)
  const marker = `#${shortHash(value)}`
  const normalized = compact !== value
  if (!normalized && displayWidth(compact) <= maxWidth) return compact
  if (maxWidth <= displayWidth(marker) + 2) return marker.slice(0, Math.max(1, maxWidth))
  if (displayWidth(compact) + displayWidth(marker) + 1 <= maxWidth) return `${compact} ${marker}`
  const visibleBudget = Math.max(2, maxWidth - displayWidth(marker) - 4)
  const suffixBudget = Math.ceil(visibleBudget * 0.7)
  const prefixBudget = visibleBudget - suffixBudget
  return `${sliceStartByWidth(compact, prefixBudget)}…${marker}…${sliceEndByWidth(compact, suffixBudget)}`
}

export function summarizedArgs(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return ''
  const visible = value.slice(0, 6).map((item) => {
    const raw = String(item)
    if (/^--[A-Za-z0-9][A-Za-z0-9_-]*$/.test(raw)) {
      return displayWidth(raw) <= 40 ? raw : `<flag#${redactionDigest(raw)}>`
    }
    if (/^-[A-Za-z0-9]$/.test(raw)) return raw
    const assignment = raw.match(/^(--?[A-Za-z0-9][A-Za-z0-9_-]*)=/)
    if (assignment) return `${compactIdentity(assignment[1], 32)}=<redacted:#${redactionDigest(raw)}>`
    return `<arg#${redactionDigest(raw)}>`
  })
  const hidden = value.length - visible.length
  if (hidden > 0) visible.push(`<另 ${hidden} 个参数；#${redactionDigest(stableJson(value))}>`)
  return visible.join(' ')
}
