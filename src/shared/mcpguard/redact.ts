import { escapeJsonPointer, unescapeJsonPointer } from './text.js'
import { type McpServerTarget, type McpToolDefinition } from './types.js'

const SECRET_VALUE_KEY = 'token|api[_-]?key|apikey|secret|password|private[_-]?key|credential'

export const SECRET_KEY = new RegExp(`(${SECRET_VALUE_KEY})`, 'i')

export const SECRET_ARG_KEY = new RegExp(`(^|[-_.])(${SECRET_VALUE_KEY})($|[-_.])`, 'i')

const SECRET_ASSIGNMENT = new RegExp(`^(?:${SECRET_VALUE_KEY})=[^&\\s]+`, 'i')

const SECRET_ASSIGNMENT_ANYWHERE = new RegExp(`(?:${SECRET_VALUE_KEY})=[^&\\s]+`, 'i')

const SECRET_QUERY = new RegExp(`(?:^|[?&])(?:${SECRET_VALUE_KEY})=`, 'i')

const SECRET_ASSIGNMENT_REDACTION = new RegExp(`((?:${SECRET_VALUE_KEY})=)([^&\\s]+)`, 'gi')

const SECRET_LITERAL = /\b(?:sk-[A-Za-z0-9][A-Za-z0-9_-]{7,}|gh[pousr]_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{12,}|ASIA[0-9A-Z]{12,})\b/g

export const HEADER_ARG_KEY = /^(h|header|headers|http-header|proxy-header)$/i

export function redactedTarget(target: McpServerTarget): Record<string, unknown> {
  return {
    serverName: redactedServerName(target),
    client: target.client,
    scope: target.scope,
    transport: target.transport,
    sourceType: target.sourceType,
    command: redactUrl(target.command),
    args: redactArgs(target.args),
    url: redactUrl(target.url),
    package: redactUrl(target.package),
    version: target.version,
    repository: redactUrl(target.repository),
    envKeys: target.envKeys,
    roots: target.roots,
    enabled: target.enabled
  }
}

export function redactedServerName(target: McpServerTarget): string {
  if (target.sourceType === 'package') return packageServerName(redactedSourcePath(target))
  return redactSensitiveText(target.serverName)
}

export function redactedSourcePath(target: McpServerTarget): string {
  if (target.sourceType !== 'package') return target.sourcePath
  return redactUrl(target.sourcePath) ?? target.sourcePath
}

export function redactSourceSpan(span?: { jsonPointer?: string }): { jsonPointer?: string } | undefined {
  if (!span?.jsonPointer) return span
  return { jsonPointer: redactJsonPointer(span.jsonPointer) }
}

function redactJsonPointer(pointer: string): string {
  if (!pointer.startsWith('/')) return redactSensitiveText(pointer)
  return pointer
    .split('/')
    .map((segment, index) => (index === 0 ? segment : escapeJsonPointer(redactSensitiveText(unescapeJsonPointer(segment)))))
    .join('/')
}

export function packageServerName(spec: string): string {
  return spec.replace(/^@/, '').replace(/[^\w.-]+/g, '_')
}

export function redactArgs(args: string[]): string[] {
  let redactNext = false
  let redactNextHeader = false
  return args.map((arg) => {
    if (redactNext) {
      redactNext = false
      return '[REDACTED]'
    }
    if (redactNextHeader) {
      redactNextHeader = false
      return redactHeaderValue(arg)
    }
    const secretFlagKey = secretArgKey(arg)
    if (secretFlagKey && SECRET_ARG_KEY.test(secretFlagKey)) {
      const eq = arg.indexOf('=')
      if (eq >= 0) return `${arg.slice(0, eq + 1)}[REDACTED]`
      redactNext = true
      return arg
    }
    if (secretFlagKey && HEADER_ARG_KEY.test(secretFlagKey)) {
      const eq = arg.indexOf('=')
      if (eq >= 0) return `${arg.slice(0, eq + 1)}${redactHeaderValue(arg.slice(eq + 1))}`
      redactNextHeader = true
      return arg
    }
    if (SECRET_ASSIGNMENT.test(arg)) {
      const eq = arg.indexOf('=')
      return `${arg.slice(0, eq + 1)}[REDACTED]`
    }
    return redactUrl(arg) ?? arg
  })
}

export function secretArgKey(arg: string): string | undefined {
  const match = arg.match(/^--?([^=\s]+)(?:=.*)?$/)
  return match?.[1]
}

function redactHeaderValue(value: string): string {
  return redactSensitiveText(value)
}

export function redactUrl(value?: string): string | undefined {
  if (!value) return value
  if (containsSecretHeader(value)) return redactSensitiveText(value)
  try {
    const url = new URL(value)
    if (url.username) url.username = '[REDACTED]'
    if (url.password) url.password = '[REDACTED]'
    for (const key of [...url.searchParams.keys()]) {
      if (SECRET_KEY.test(key)) url.searchParams.set(key, 'REDACTED')
    }
    return redactSensitiveText(url.toString())
  } catch {
    return redactSensitiveText(value)
  }
}

export function containsSecretHeader(value: string): boolean {
  return /\b(?:(?:proxy-)?authorization|x-api-key|api-key|x-auth-token|cookie)\s*:/i.test(value)
}

export function containsAuthScheme(value: string): boolean {
  return /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/i.test(value)
}

export function containsSecretAssignment(value: string): boolean {
  return SECRET_ASSIGNMENT.test(value)
}

export function containsSecretUrlCredential(value: string): boolean {
  if (containsSecretHeader(value)) return true
  try {
    const url = new URL(value)
    return Boolean(url.username || url.password || [...url.searchParams.keys()].some((key) => SECRET_KEY.test(key)))
  } catch {
    return SECRET_QUERY.test(value)
  }
}

export function containsSecretFieldCredential(value: string): boolean {
  return containsSecretUrlCredential(value) || SECRET_ASSIGNMENT_ANYWHERE.test(value) || containsAuthScheme(value) || containsSecretLiteral(value)
}

export function containsSecretLiteral(value: string): boolean {
  SECRET_LITERAL.lastIndex = 0
  return SECRET_LITERAL.test(value)
}

function redactSensitiveText(value: string): string {
  return redactSecretLiterals(redactAuthHeaders(redactAuthSchemes(redactSecretAssignments(value))))
}

function redactSecretAssignments(value: string): string {
  return value.replace(SECRET_ASSIGNMENT_REDACTION, (_match, prefix: string, secret: string) => {
    if (secret === 'REDACTED' || secret === '[REDACTED]') return `${prefix}${secret}`
    return `${prefix}[REDACTED]`
  })
}

function redactAuthSchemes(value: string): string {
  return value.replace(/\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]+)/gi, (_match, scheme: string, secret: string) => {
    if (secret === 'REDACTED' || secret === '[REDACTED]') return `${scheme} ${secret}`
    return `${scheme} [REDACTED]`
  })
}

function redactAuthHeaders(value: string): string {
  return value
    .replace(/\b((?:proxy-)?authorization\s*:\s*)(Bearer|Basic)?\s*([^\r\n,;]+)/gi, (_match, prefix: string, scheme: string | undefined, secret: string) => {
      if (secret.trim() === 'REDACTED' || secret.trim() === '[REDACTED]') return `${prefix}${scheme ? `${scheme} ` : ''}${secret.trim()}`
      return `${prefix}${scheme ? `${scheme} ` : ''}[REDACTED]`
    })
    .replace(/\b((?:x-api-key|api-key|x-auth-token|cookie)\s*:\s*)([^\r\n]+)/gi, (_match, prefix: string, secret: string) => {
      if (secret.trim() === 'REDACTED' || secret.trim() === '[REDACTED]') return `${prefix}${secret}`
      return `${prefix}[REDACTED]`
    })
}

function redactSecretLiterals(value: string): string {
  SECRET_LITERAL.lastIndex = 0
  return value.replace(SECRET_LITERAL, '[REDACTED]')
}

export function canonicalTool(tool: McpToolDefinition): Record<string, unknown> {
  return { name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema ?? null }
}
