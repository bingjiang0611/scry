import type { TraceEvent } from './trace.js'
import { claudeTranscriptUsageKey } from './usage-dedupe.js'
import {
  injectedSkillName,
  type NormalizeCtx,
  transcriptUsageResult
} from './normalize-core.js'
import {
  mergeInjectedTranscriptIdentity,
  transcriptIdentityContradictory,
  transcriptIdentityEligible,
  transcriptProviderTurnId,
  transcriptRequestSetId
} from './normalize-transcript-identity.js'
import { extractUserText, normalizeSdkMessage } from './normalize-sdk.js'

export type { NormalizeCtx } from './normalize-core.js'
export { extractUserText, humanEvent, normalizeSdkMessage } from './normalize-sdk.js'

export interface ParsedTurn {
  userText: string
  startedAt?: string
  providerTurnId?: string
  stopReason?: string
  requestSetId?: string
  identityEligible?: boolean
  identityContradictory?: boolean
  providerVersion?: string
  nativeToolTimestamps?: {
    totalCalls: number
    missingTimestampCalls: number
    earliestCallAt?: string
  }
  items: TraceEvent[]
}

function isClaudeTaskNotification(line: Record<string, unknown>, text: string): boolean {
  const origin = line.origin
  const originKind = origin && typeof origin === 'object' && !Array.isArray(origin)
    ? (origin as Record<string, unknown>).kind
    : undefined
  return originKind === 'task-notification' || text.trimStart().startsWith('<task-notification>')
}

function transcriptContextForLine(ctx: NormalizeCtx, line: Record<string, unknown>): NormalizeCtx {
  const timestamp = typeof line.timestamp === 'string' && Number.isFinite(Date.parse(line.timestamp)) ? line.timestamp : undefined
  return timestamp ? { ...ctx, now: () => timestamp } : ctx
}

function syncTranscriptContext(ctx: NormalizeCtx, lineCtx: NormalizeCtx): void {
  if (lineCtx === ctx) return
  ctx.latestContextTokens = lineCtx.latestContextTokens
  ctx.latestContextModel = lineCtx.latestContextModel
  ctx.lastSkillName = lineCtx.lastSkillName
  ctx.skillMarkerByName = lineCtx.skillMarkerByName
  ctx.toolUseById = lineCtx.toolUseById
  ctx.agentToolUseIds = lineCtx.agentToolUseIds
  ctx.agentTaskToolUseById = lineCtx.agentTaskToolUseById
}

export interface TranscriptParseState {
  turns: ParsedTurn[]
  cur: ParsedTurn | null
  pendingBeforeFirstTurn: TraceEvent[]
  suppressMetaAssistant: boolean
  seenAssistantUsage: Set<string>
}

export function createTranscriptParseState(): TranscriptParseState {
  return { turns: [], cur: null, pendingBeforeFirstTurn: [], suppressMetaAssistant: false,
    seenAssistantUsage: new Set() }
}

export function appendTranscriptToTurns(content: string, ctx: NormalizeCtx, state: TranscriptParseState): ParsedTurn[] {
  const { turns, seenAssistantUsage } = state
  let { cur, pendingBeforeFirstTurn, suppressMetaAssistant } = state
  for (const line of content.split('\n')) {
    if (!line.trim()) continue
    let o: Record<string, unknown>
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    const lineCtx = transcriptContextForLine(ctx, o)
    try {
      if (o.type === 'user') {
        if (o.isCompactSummary === true) {
          suppressMetaAssistant = false
          continue
        }
        const text = extractUserText((o.message as Record<string, unknown> | undefined)?.content)
        if (isClaudeTaskNotification(o, text)) {
          suppressMetaAssistant = false
          continue
        }
        const injectedSkill = text ? injectedSkillName(text) : undefined
        if (o.isMeta === true && !injectedSkill) {
          cur = null
          suppressMetaAssistant = true
          continue
        }
        if (text && !injectedSkill) {
          lineCtx.lastSkillName = undefined
          lineCtx.skillMarkerByName = undefined
        }
        const rowVersion = typeof o.version === 'string' && o.version.trim().length > 0 && o.version.trim().length <= 128 && !/[\r\n]/.test(o.version)
          ? o.version.trim()
          : undefined
        const userEvents = normalizeSdkMessage(o, lineCtx)
        if (injectedSkill && cur) {
          mergeInjectedTranscriptIdentity(cur, o)
          if (!cur.providerVersion && rowVersion) cur.providerVersion = rowVersion
          cur.items.push(...userEvents)
        } else if (text) {
          suppressMetaAssistant = false
          const startedAt = typeof o.timestamp === 'string' && Number.isFinite(Date.parse(o.timestamp)) ? o.timestamp : undefined
          cur = {
            userText: text,
            ...(startedAt ? { startedAt } : {}),
            ...(transcriptProviderTurnId(o) ? { providerTurnId: transcriptProviderTurnId(o) } : {}),
            ...(transcriptRequestSetId(o) ? { requestSetId: transcriptRequestSetId(o) } : {}),
            ...(transcriptIdentityEligible(o) ? {} : { identityEligible: false }),
            ...(transcriptIdentityContradictory(o) ? { identityContradictory: true } : {}),
            ...(rowVersion ? { providerVersion: rowVersion } : {}),
            nativeToolTimestamps: { totalCalls: 0, missingTimestampCalls: 0 },
            items: []
          }
          if (pendingBeforeFirstTurn.length) {
            cur.items.push(...pendingBeforeFirstTurn)
            pendingBeforeFirstTurn = []
          }
          cur.items.push(...userEvents)
          turns.push(cur)
        } else if (cur) {
          if (!cur.providerVersion && rowVersion) cur.providerVersion = rowVersion
          cur.items.push(...userEvents)
        }
      } else if (o.type === 'system' || o.type === 'attachment') {
        const events = normalizeSdkMessage(o, lineCtx)
        if (events.length === 0) continue
        if (cur) cur.items.push(...events)
        else pendingBeforeFirstTurn.push(...events)
      } else if (o.type === 'assistant' && cur && !suppressMetaAssistant) {
        if (!cur.providerVersion && typeof o.version === 'string') {
          const trimmed = o.version.trim()
          if (trimmed.length > 0 && trimmed.length <= 128 && !/[\r\n]/.test(trimmed)) cur.providerVersion = trimmed
        }
        const msg = o.message as Record<string, unknown> | undefined
        const content = msg?.content
        if (Array.isArray(content)) {
          const explicitMs = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN
          const explicitAt = Number.isFinite(explicitMs) ? new Date(explicitMs).toISOString() : undefined
          const tracker = (cur.nativeToolTimestamps ??= { totalCalls: 0, missingTimestampCalls: 0 })
          for (const block of content as Array<Record<string, unknown>>) {
            if (!block || typeof block !== 'object' || block.type !== 'tool_use') continue
            tracker.totalCalls++
            if (explicitAt) {
              if (!tracker.earliestCallAt || explicitMs < Date.parse(tracker.earliestCallAt)) {
                tracker.earliestCallAt = explicitAt
              }
            } else {
              tracker.missingTimestampCalls++
            }
          }
        }
        cur.items.push(...normalizeSdkMessage(o, lineCtx))
        if (typeof msg?.stop_reason === 'string') cur.stopReason = msg.stop_reason
        const usageResult = transcriptUsageResult(msg, lineCtx)
        if (usageResult) {
          const usageKey = claudeTranscriptUsageKey({
            messageId: typeof msg?.id === 'string' ? msg.id : undefined,
            requestId: typeof o.requestId === 'string' ? o.requestId : undefined
          })
          if (!usageKey || !seenAssistantUsage.has(usageKey)) {
            if (usageKey) seenAssistantUsage.add(usageKey)
            cur.items.push(usageResult)
          }
        }
      }
    } finally {
      syncTranscriptContext(ctx, lineCtx)
    }
  }
  state.cur = cur
  state.pendingBeforeFirstTurn = pendingBeforeFirstTurn
  state.suppressMetaAssistant = suppressMetaAssistant
  return turns
}

export function parseTranscriptToTurns(content: string, ctx: NormalizeCtx): ParsedTurn[] {
  return appendTranscriptToTurns(content, ctx, createTranscriptParseState())
}
