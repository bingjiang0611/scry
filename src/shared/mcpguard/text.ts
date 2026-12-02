import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { relative } from 'node:path'
import { resolve } from 'node:path'
import { type InventoryTarget, type McpServerTarget } from './types.js'

export const HOME = homedir()

export function hashJson(value: unknown): string {
  return hashText(stableJson(value))
}

export function hashText(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`)
    .join(',')}}`
}

export function evidenceId(target: InventoryTarget, path: string): string {
  return `ev_${hashText(`${target.targetId}:${path}`).slice(0, 12)}`
}

export function stableId(name: string, path: string): string {
  return `srv_${hashText(`${path}:${name}`).slice(0, 12)}`
}

export function mcpConfigTargetId(
  serverName: string,
  sourcePath: string,
  pointer: string,
  workspaceRoot: string,
  home: string
): string {
  return stableId(
    serverName,
    portableTargetIdentity(sourcePath, 'local_config', pointer, workspaceRoot, home)
  )
}

export function portableTargetIdentity(sourcePath: string, sourceType: McpServerTarget['sourceType'], pointer?: string, workspaceRoot?: string, home = HOME): string {
  const sourceIdentity = sourceType === 'package' ? `package:${sourcePath}` : portablePathIdentity(sourcePath, workspaceRoot, home)
  const pointerIdentity = pointer ? portableJsonPointer(pointer, workspaceRoot, home) : undefined
  return pointerIdentity ? `${sourceIdentity}:${pointerIdentity}` : sourceIdentity
}

function portablePathIdentity(path: string, workspaceRoot?: string, home = HOME): string {
  const resolved = normalizePath(path)
  if (workspaceRoot) {
    const root = normalizePath(workspaceRoot)
    if (isSameOrParentPath(root, resolved)) return `cwd:${relativePathIdentity(root, resolved)}`
  }
  const homeRoot = normalizePath(home)
  if (isSameOrParentPath(homeRoot, resolved)) return `home:${relativePathIdentity(homeRoot, resolved)}`
  return `path:${resolved}`
}

function relativePathIdentity(root: string, path: string): string {
  return (relative(root, path) || '.').replace(/\\/g, '/')
}

function portableJsonPointer(pointer: string, workspaceRoot?: string, home = HOME): string {
  if (!pointer.startsWith('/')) return pointer
  return pointer
    .split('/')
    .map((segment, index) => (index === 0 ? segment : escapeJsonPointer(portablePointerSegment(unescapeJsonPointer(segment), workspaceRoot, home))))
    .join('/')
}

function portablePointerSegment(segment: string, workspaceRoot?: string, home = HOME): string {
  if (!segment.startsWith('/')) return segment
  return portablePathIdentity(segment, workspaceRoot, home)
}

export function ambiguousLegacyBaselineKeys(targets: McpServerTarget[]): Set<string> {
  const counts = new Map<string, number>()
  for (const target of targets) {
    for (const tool of target.tools) {
      const key = baselineServerToolKey(target.serverName, tool.name)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
  }
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([key]) => key))
}

export function baselineTargetToolKey(targetId: string, toolName: string): string {
  return `${targetId}:${toolName}`
}

export function baselineServerToolKey(serverName: string, toolName: string): string {
  return `${serverName}:${toolName}`
}

export function normalizePath(path: string): string {
  return resolve(path).replace(/\/+$/, '') || '/'
}

export function isSameOrParentPath(parent: string, child: string): boolean {
  if (parent === '/') return true
  return child === parent || child.startsWith(`${parent}/`)
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v))
}

export function stringValue(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined
}

export function arrayStrings(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

export function escapeJsonPointer(value: string): string {
  return value.replace(/~/g, '~0').replace(/\//g, '~1')
}

export function unescapeJsonPointer(value: string): string {
  return value.replace(/~1/g, '/').replace(/~0/g, '~')
}

export function samePath(a: string, b: string): boolean {
  return resolve(a) === resolve(b)
}

export function parseTomlDocument(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {}
  let table: Record<string, unknown> = root
  let pending: { table: Record<string, unknown>; keyPath: string[]; value: string } | undefined
  for (const rawLine of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim()
    if (!line) continue
    if (pending) {
      pending.value = `${pending.value}\n${line}`
      if (tomlValueIsComplete(pending.value)) {
        assignTomlValue(pending.table, pending.keyPath, parseTomlValue(pending.value.trim()))
        pending = undefined
      }
      continue
    }
    const tableMatch = line.match(/^\[([^\]]+)\]$/)
    if (tableMatch) {
      table = ensureTomlTable(root, splitTomlDottedKey(tableMatch[1]))
      continue
    }
    const eq = findTopLevelChar(line, '=')
    if (eq < 0) continue
    const keyPath = splitTomlDottedKey(line.slice(0, eq).trim())
    const value = line.slice(eq + 1).trim()
    if (!tomlValueIsComplete(value)) {
      pending = { table, keyPath, value }
      continue
    }
    assignTomlValue(table, keyPath, parseTomlValue(value))
  }
  if (pending) assignTomlValue(pending.table, pending.keyPath, parseTomlValue(pending.value.trim()))
  return root
}

function ensureTomlTable(root: Record<string, unknown>, path: string[]): Record<string, unknown> {
  let cur = root
  for (const part of path) {
    const next = cur[part]
    if (isRecord(next)) {
      cur = next
      continue
    }
    const created: Record<string, unknown> = {}
    cur[part] = created
    cur = created
  }
  return cur
}

function assignTomlValue(target: Record<string, unknown>, path: string[], value: unknown): void {
  if (!path.length) return
  let cur = target
  for (const part of path.slice(0, -1)) cur = ensureTomlTable(cur, [part])
  cur[path[path.length - 1]] = value
}

function parseTomlValue(value: string): unknown {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) return parseTomlString(value)
  if (value === 'true') return true
  if (value === 'false') return false
  if (value.startsWith('[') && value.endsWith(']')) {
    const inner = value.slice(1, -1).trim()
    return inner ? splitTopLevel(inner, ',').filter((part) => part.trim()).map((part) => parseTomlValue(part.trim())) : []
  }
  if (value.startsWith('{') && value.endsWith('}')) {
    const out: Record<string, unknown> = {}
    const inner = value.slice(1, -1).trim()
    for (const entry of inner ? splitTopLevel(inner, ',') : []) {
      const eq = findTopLevelChar(entry, '=')
      if (eq < 0) continue
      assignTomlValue(out, splitTomlDottedKey(entry.slice(0, eq).trim()), parseTomlValue(entry.slice(eq + 1).trim()))
    }
    return out
  }
  const numeric = Number(value)
  return Number.isFinite(numeric) && /^[-+]?\d+(?:\.\d+)?$/.test(value) ? numeric : value
}

function parseTomlString(value: string): string {
  if (value.startsWith("'")) return value.slice(1, -1)
  try {
    return JSON.parse(value) as string
  } catch {
    return value.slice(1, -1)
  }
}

function tomlValueIsComplete(value: string): boolean {
  let quote: '"' | "'" | null = null
  let escaped = false
  let depth = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (quote === '"' && ch === '\\' && !escaped) {
      escaped = true
      continue
    }
    if (!escaped && (ch === '"' || ch === "'")) quote = quote === ch ? null : quote ?? ch
    if (!quote && (ch === '[' || ch === '{')) depth += 1
    if (!quote && (ch === ']' || ch === '}')) depth -= 1
    escaped = false
  }
  return !quote && depth <= 0
}

function stripTomlComment(line: string): string {
  let quote: '"' | "'" | null = null
  let escaped = false
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (quote === '"' && ch === '\\' && !escaped) {
      escaped = true
      continue
    }
    if (!escaped && (ch === '"' || ch === "'")) quote = quote === ch ? null : quote ?? ch
    if (!quote && ch === '#') return line.slice(0, i)
    escaped = false
  }
  return line
}

function splitTomlDottedKey(value: string): string[] {
  return splitTopLevel(value, '.').map((part) => parseTomlKey(part.trim())).filter(Boolean)
}

function parseTomlKey(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) return parseTomlString(value)
  return value
}

function splitTopLevel(value: string, delimiter: ',' | '.'): string[] {
  const parts: string[] = []
  let quote: '"' | "'" | null = null
  let escaped = false
  let depth = 0
  let start = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (quote === '"' && ch === '\\' && !escaped) {
      escaped = true
      continue
    }
    if (!escaped && (ch === '"' || ch === "'")) quote = quote === ch ? null : quote ?? ch
    if (!quote && (ch === '[' || ch === '{')) depth += 1
    if (!quote && (ch === ']' || ch === '}')) depth -= 1
    if (!quote && depth === 0 && ch === delimiter) {
      parts.push(value.slice(start, i).trim())
      start = i + 1
    }
    escaped = false
  }
  parts.push(value.slice(start).trim())
  return parts
}

function findTopLevelChar(value: string, needle: '='): number {
  let quote: '"' | "'" | null = null
  let escaped = false
  let depth = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (quote === '"' && ch === '\\' && !escaped) {
      escaped = true
      continue
    }
    if (!escaped && (ch === '"' || ch === "'")) quote = quote === ch ? null : quote ?? ch
    if (!quote && (ch === '[' || ch === '{')) depth += 1
    if (!quote && (ch === ']' || ch === '}')) depth -= 1
    if (!quote && depth === 0 && ch === needle) return i
    escaped = false
  }
  return -1
}
