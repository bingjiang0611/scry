import type { ModelUsageRow, TraceEvent, TraceKind } from './trace.js'
import { classifyTool, fileOpOf, toolInvocation } from './trace.js'
import { skillLifetimeKey } from './logical-calls.js'
import { classifyDanger } from './danger.js'

export interface NormalizeCtx {
  runId: string
  agentId?: string
  cwd?: string
  newId: () => string
  now: () => string
  latestContextTokens?: number
  latestContextModel?: string
  contextTokensFromUsage?: (usage: unknown) => number
  lastSkillName?: string
  skillMarkerByName?: Map<string, TraceEvent>
  providerId?: import('./provider.js').ProviderId
  toolUseById?: Map<string, TraceEvent>
  agentToolUseIds?: Set<string>
  agentTaskToolUseById?: Map<string, string>
  streamMessageIds?: Map<string, string>
}

export interface Block {
  type: string
  text?: string
  thinking?: string
  id?: string
  name?: string
  input?: Record<string, unknown>
}

export type BasePartial = Omit<Partial<TraceEvent>, 'id' | 'ts' | 'runId' | 'agentId'> & {
  kind: TraceKind
  stage: string
}

export function base(ctx: NormalizeCtx, partial: BasePartial): TraceEvent {
  return { id: ctx.newId(), ts: ctx.now(), runId: ctx.runId, agentId: ctx.agentId, ...partial }
}

export function contextTokensFromUsage(usage: unknown): number {
  const u = (usage as Record<string, number> | undefined) ?? {}
  return (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)
}

function usageNumber(usage: unknown, key: string): number | undefined {
  const value = (usage as Record<string, unknown> | undefined)?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function cacheCreationSplit(usage: unknown): { cacheCreation5mTokens?: number; cacheCreation1hTokens?: number } {
  const cache = (usage as Record<string, unknown> | undefined)?.cache_creation as Record<string, unknown> | undefined
  const fiveMin = cache?.ephemeral_5m_input_tokens
  const oneHour = cache?.ephemeral_1h_input_tokens
  return {
    cacheCreation5mTokens: typeof fiveMin === 'number' && Number.isFinite(fiveMin) ? fiveMin : undefined,
    cacheCreation1hTokens: typeof oneHour === 'number' && Number.isFinite(oneHour) ? oneHour : undefined
  }
}

export function injectedSkillName(text: string): string | undefined {
  const m = text.match(/^Base directory for this skill:\s*(.+?)\s*$/m)
  if (!m) return undefined
  return cleanSkillPart(m[1].split('/').filter(Boolean).pop())
}

export function activatedSkillName(text: string): string | undefined {
  const m = text.trim().match(/^Skill \*\*(.+?)\*\* activated\.?$/i)
  if (!m) return undefined
  return cleanSkillPart(m[1])
}

export function cleanSkillPart(part: string | undefined): string | undefined {
  const s = part?.trim().replace(/[),;]+$/g, '')
  if (!s || s === '.' || s === '..') return undefined
  return s
}

export function skillInjectionEvent(ctx: NormalizeCtx, name: string, input: Record<string, unknown>, messageId?: string): TraceEvent[] {
  const skill = cleanSkillPart(name)
  if (!skill) return []
  const key = skillLifetimeKey(skill)
  const seenAt = ctx.now()
  const sighting = input.source === 'skill_activation' ? 'activatedAt' : 'injectedAt'
  const existing = ctx.skillMarkerByName?.get(key)
  if (existing) {
    const merged = { ...((existing.input as Record<string, unknown> | undefined) ?? {}) }
    if (merged[sighting] === undefined) merged[sighting] = seenAt
    if (sighting === 'injectedAt' && existing.name !== skill) merged.injectedName = skill
    existing.input = merged
    return []
  }
  if (ctx.lastSkillName === key) return []
  ctx.lastSkillName = key
  const event = base(ctx, {
    kind: 'skill',
    stage: `skill:${skill}`,
    tool: 'Skill',
    name: skill,
    input: { ...input, [sighting]: seenAt },
    messageId
  })
  ;(ctx.skillMarkerByName ??= new Map()).set(key, event)
  return [event]
}

export function transcriptUsageResult(msg: Record<string, unknown> | undefined, ctx: NormalizeCtx): TraceEvent | null {
  const usage = msg?.usage
  if (!usage || typeof usage !== 'object') return null
  const model = typeof msg?.model === 'string' ? msg.model : 'unknown'
  const inputTokens = usageNumber(usage, 'input_tokens') ?? 0
  const outputTokens = usageNumber(usage, 'output_tokens') ?? 0
  const cacheReadTokens = usageNumber(usage, 'cache_read_input_tokens') ?? 0
  const cacheCreationTokens = usageNumber(usage, 'cache_creation_input_tokens') ?? 0
  if (inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens === 0) return null
  const split = cacheCreationSplit(usage)
  const modelRow: ModelUsageRow = {
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    ...split
  }
  return base(ctx, {
    kind: 'harness',
    stage: 'result',
    text: 'transcript assistant usage',
    tokensIn: inputTokens,
    tokensOut: outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    ...split,
    contextTokens: contextTokensFromUsage(usage) || undefined,
    contextModel: model,
    contextUsageSource: 'provider_transcript',
    contextUsageQuality: 'exact',
    modelUsage: [modelRow]
  })
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export function normalizeBlocks(
  blocks: Block[],
  parentToolUseId: string | null,
  ctx: NormalizeCtx,
  messageId?: string
): TraceEvent[] {
  const out: TraceEvent[] = []
  for (const b of blocks) {
    if (b.type === 'text' && b.text) {
      out.push(base(ctx, { kind: 'model', stage: 'text', text: b.text, parentToolUseId, messageId }))
    } else if (b.type === 'thinking' && b.thinking) {
      out.push(base(ctx, { kind: 'model', stage: 'thinking', thinking: b.thinking, parentToolUseId, messageId }))
    } else if (b.type === 'tool_use' && b.name) {
      const invocation = toolInvocation(b.name, b.input)
      const cls = classifyTool(invocation.tool, invocation.input)
      if (cls.kind === 'skill') ctx.lastSkillName = cls.name.toLowerCase()
      const fo = fileOpOf(invocation.tool, invocation.input)
      const danger = classifyDanger(invocation.tool, invocation.input, ctx.cwd)
      const event = base(ctx, {
          kind: cls.kind,
          stage: `${cls.kind}:${cls.name}`,
          tool: invocation.tool,
          name: cls.name,
          toolUseId: b.id,
          parentToolUseId,
          messageId,
          input: invocation.input,
          ...invocation.mcp,
          ...fo,
          ...(danger ? { danger } : {})
        })
      if (b.id) {
        (ctx.toolUseById ??= new Map()).set(b.id, event)
        if (cls.kind === 'agent') (ctx.agentToolUseIds ??= new Set()).add(b.id)
      }
      out.push(event)
    }
  }
  return out
}
