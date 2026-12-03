import type { ModelUsageRow, TraceEvent } from './trace.js'
import { classifyRunTermination } from './runtime.js'
import { mcpPayloadFailed } from './trace.js'
import {
  base,
  contextTokensFromUsage,
  injectedSkillName,
  normalizeBlocks,
  skillInjectionEvent,
  type Block,
  type NormalizeCtx,
  stringValue
} from './normalize-core.js'
import { normalizeHookAttachment, normalizeHookMessage } from './normalize-hooks.js'
import { transcriptIntervention } from './normalize-intervention.js'

export function normalizeSdkMessage(msg: unknown, ctx: NormalizeCtx): TraceEvent[] {
  const m = msg as Record<string, unknown>
  if (!m || typeof m !== 'object') return []
  if (m.type === 'system') return normalizeHookMessage(m, ctx)
  if (m.type === 'attachment') return normalizeHookAttachment(m, ctx)
  if (m.type === 'assistant') {
    const msg = m.message as Record<string, unknown> | undefined
    const ctxTokens = ctx.contextTokensFromUsage?.(msg?.usage) ?? contextTokensFromUsage(msg?.usage)
    if (ctxTokens > 0) {
      ctx.latestContextTokens = ctxTokens
      ctx.latestContextModel = typeof msg?.model === 'string' && msg.model ? msg.model : undefined
    }
    const content = msg?.content as Block[] | undefined
    if (Array.isArray(content)) {
      return normalizeBlocks(content, (m.parent_tool_use_id as string | null) ?? null, ctx, msg?.id as string | undefined)
    }
  }
  if (m.type === 'user') {
    const content = (m.message as Record<string, unknown> | undefined)?.content
    if (typeof content === 'string') {
      const name = injectedSkillName(content)
      return name ? skillInjectionEvent(ctx, name, { source: 'skill_injection' }) : []
    }
    if (Array.isArray(content)) {
      const out: TraceEvent[] = []
      const resultBlocks = (content as Array<Record<string, unknown>>).filter((block) => block.type === 'tool_result')
      const outerFailure = outerToolResultFailure(m)
      const outerResult = outerToolResultRecord(m)
      for (const b of content as Array<Record<string, unknown>>) {
        if (b.type === 'text' && typeof b.text === 'string') {
          const name = injectedSkillName(b.text)
          if (name) out.push(...skillInjectionEvent(ctx, name, { source: 'skill_injection' }))
        } else if (b.type === 'tool_result' && b.tool_use_id) {
          const toolUseId = String(b.tool_use_id)
          const started = ctx.toolUseById?.get(toolUseId)
          ctx.toolUseById?.delete(toolUseId)
          const output = typeof b.content === 'string' ? b.content : JSON.stringify(b.content)
          const outerResultToolUseId = stringValue(outerResult?.toolUseId ?? outerResult?.tool_use_id)
          const resultMetadataApplies = outerResultToolUseId
            ? outerResultToolUseId === toolUseId
            : resultBlocks.length === 1
          const agentResultStatus = started?.kind === 'agent' && resultMetadataApplies
            ? stringValue(outerResult?.status)
            : undefined
          if (agentResultStatus === 'async_launched' || agentResultStatus === 'remote_launched') {
            const taskId = stringValue(
              outerResult?.taskId ?? outerResult?.task_id ?? outerResult?.agentId ?? outerResult?.agent_id
            )
            if (taskId) (ctx.agentTaskToolUseById ??= new Map()).set(taskId, toolUseId)
          }
          const toolFailure = b.is_error === true ||
            (outerFailure?.failed === true && (
              outerFailure.toolUseId === toolUseId ||
              (!outerFailure.toolUseId && resultBlocks.length === 1)
            )) ||
            (started?.isMcp === true && mcpPayloadFailed(output))
          const intervention = transcriptIntervention({
            ctx,
            started,
            toolUseId,
            isError: toolFailure,
            outerResult: resultMetadataApplies ? outerResult : undefined,
            text: output
          })
          if (intervention.intervention) {
            out.push(base(ctx, {
              kind: 'human',
              stage: 'intervention',
              toolUseId,
              durationMs: intervention.intervention.durationMs,
              intervention: intervention.intervention,
              runtimeMetadata: { source: 'provider_transcript_intervention' }
            }))
          }
          const denialResolution = intervention.intervention?.kind === 'permission'
            ? intervention.intervention.resolution
            : undefined
          out.push(
            base(ctx, {
              kind: 'tool',
              stage: 'tool_result',
              toolUseId,
              tool: started?.tool,
              name: started?.name,
              isMcp: started?.isMcp,
              mcpServer: started?.mcpServer,
              mcpAction: started?.mcpAction,
              mcpTool: started?.mcpTool,
              mcpCalls: started?.mcpCalls,
              fileOp: started?.fileOp,
              filePath: started?.filePath,
              text: output,
              output,
              isError: toolFailure,
              ...(agentResultStatus || intervention.gap || denialResolution ? {
                runtimeMetadata: {
                  ...(agentResultStatus ? { source: 'provider_agent_result', agentStatus: agentResultStatus } : {}),
                  ...(intervention.gap ? { interventionGap: intervention.gap } : {}),
                  ...(denialResolution ? { denialResolution } : {})
                }
              } : {})
            })
          )
        }
      }
      return out
    }
  }
  if (m.type === 'stream_event') {
    const e = m.event as Record<string, unknown> | undefined
    const streamKey = String(m.parent_tool_use_id ?? '')
    if (e?.type === 'message_start') {
      const message = e.message as Record<string, unknown> | undefined
      if (typeof message?.id === 'string') (ctx.streamMessageIds ??= new Map()).set(streamKey, message.id)
    }
    if (e?.type === 'message_stop') {
      const messageId = ctx.streamMessageIds?.get(streamKey)
      ctx.streamMessageIds?.delete(streamKey)
      return [base(ctx, {
        kind: 'harness', stage: 'runtime:llm_stream_end', messageId,
        parentToolUseId: (m.parent_tool_use_id as string | null) ?? null
      })]
    }
    const delta = e?.delta as Record<string, unknown> | undefined
    if (e?.type === 'content_block_delta' && delta?.type === 'text_delta' && typeof delta.text === 'string') {
      return [base(ctx, {
        kind: 'model',
        stage: 'text_delta',
        text: delta.text,
        messageId: ctx.streamMessageIds?.get(streamKey),
        parentToolUseId: (m.parent_tool_use_id as string | null) ?? null
      })]
    }
    return []
  }
  if (m.type === 'result') {
    const u = (m.usage as Record<string, number> | undefined) ?? {}
    const resultText = typeof m.result === 'string' && m.result.trim() ? m.result : undefined
    const resultErrors = Array.isArray(m.errors)
      ? m.errors.filter((error): error is string => typeof error === 'string' && !!error.trim())
      : []
    const providerStopReason = typeof m.stop_reason === 'string' && m.stop_reason.trim()
      ? m.stop_reason.trim()
      : typeof m.terminal_reason === 'string' && m.terminal_reason.trim()
        ? m.terminal_reason.trim()
        : undefined
    const terminationReason = classifyRunTermination({
      rawReason: providerStopReason,
      subtype: m.subtype,
      message: resultErrors.join('\n') || resultText
    })
    const mu = m.modelUsage as
      | Record<
          string,
          {
            inputTokens?: number
            outputTokens?: number
            cacheReadInputTokens?: number
            cacheCreationInputTokens?: number
            costUSD?: number
            contextWindow?: number
          }
        >
      | undefined
    const modelUsage: ModelUsageRow[] = []
    let tin = 0
    let tout = 0
    let cr = 0
    let cc = 0
    if (mu && typeof mu === 'object') {
      for (const [model, v] of Object.entries(mu)) {
        tin += v.inputTokens ?? 0
        tout += v.outputTokens ?? 0
        cr += v.cacheReadInputTokens ?? 0
        cc += v.cacheCreationInputTokens ?? 0
        modelUsage.push({
          model,
          inputTokens: v.inputTokens,
          outputTokens: v.outputTokens,
          cacheReadTokens: v.cacheReadInputTokens,
          cacheCreationTokens: v.cacheCreationInputTokens,
          costUsd: v.costUSD,
          costSource: v.costUSD != null ? 'sdk_estimate' : undefined,
          costConfidence: v.costUSD != null ? 'estimated' : undefined,
          costUnit: v.costUSD != null ? 'usd' : undefined,
          contextWindow: v.contextWindow
        })
      }
    }
    const hasMu = modelUsage.length > 0
    const fallbackCtxTokens = ctx.contextTokensFromUsage?.(u) ?? contextTokensFromUsage(u)
    const ctxTokens = ctx.latestContextTokens ?? fallbackCtxTokens
    const modelCostRows = modelUsage.filter((row) => row.costUsd != null)
    const modelCostUsd = modelCostRows.length === modelUsage.length && modelUsage.length > 0 ? modelCostRows.reduce((s, row) => s + (row.costUsd ?? 0), 0) : undefined
    const resultCostUsd = typeof m.total_cost_usd === 'number' ? m.total_cost_usd : modelCostUsd
    const resultCostSource = resultCostUsd != null ? 'sdk_estimate' : undefined
    const resultCostConfidence = resultCostUsd != null ? 'estimated' : undefined
    return [
      base(ctx, {
        kind: 'harness',
        stage: 'result',
        text: resultText ?? (resultErrors.length > 0 ? resultErrors.join('\n') : undefined) ?? (m.subtype as string | undefined),
        costUsd: resultCostUsd,
        costSource: resultCostSource,
        costConfidence: resultCostConfidence,
        costUnit: resultCostUsd != null ? 'usd' : undefined,
        tokensIn: hasMu ? tin : u.input_tokens,
        tokensOut: hasMu ? tout : u.output_tokens,
        cacheReadTokens: hasMu ? cr : u.cache_read_input_tokens,
        cacheCreationTokens: hasMu ? cc : u.cache_creation_input_tokens,
        ...(ctxTokens > 0 ? {
          contextTokens: ctxTokens,
          contextModel: ctx.latestContextModel ?? (modelUsage.length === 1 ? modelUsage[0].model : undefined),
          contextUsageSource: 'provider_usage',
          contextUsageQuality: 'exact' as const
        } : {}),
        durationMs: m.duration_ms as number | undefined,
        durationApiMs: m.duration_api_ms as number | undefined,
        modelUsage: hasMu ? modelUsage : undefined,
        isError: m.subtype !== 'success' || m.is_error === true,
        ...(terminationReason ? { terminationReason } : {}),
        ...(providerStopReason ? { providerStopReason } : {}),
        runtimeMetadata: {
          resultSubtype: m.subtype,
          stopReason: providerStopReason ?? null
        }
      })
    ]
  }
  return []
}

export function humanEvent(prompt: string, ctx: NormalizeCtx): TraceEvent {
  return base(ctx, { kind: 'human', stage: 'prompt', text: prompt.slice(0, 500) })
}

export function extractUserText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const t = content.find((b) => (b as Block).type === 'text') as Block | undefined
    return t?.text ?? ''
  }
  return ''
}

function outerToolResultRecord(message: Record<string, unknown>): Record<string, unknown> | undefined {
  let raw = message.toolUseResult ?? message.tool_use_result
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) as unknown } catch { return undefined }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  return raw as Record<string, unknown>
}

function outerToolResultFailure(message: Record<string, unknown>): { failed: boolean; toolUseId?: string } | undefined {
  const result = outerToolResultRecord(message)
  if (!result) return undefined
  const exitCode = typeof result.exitCode === 'number'
    ? result.exitCode
    : typeof result.exit_code === 'number'
      ? result.exit_code
      : undefined
  const toolUseId = typeof result.toolUseId === 'string'
    ? result.toolUseId
    : typeof result.tool_use_id === 'string'
      ? result.tool_use_id
      : undefined
  return {
    toolUseId,
    failed: result.isError === true ||
      result.is_error === true ||
      result.kind === 'failed' ||
      result.status === 'failed' ||
      (exitCode != null && exitCode !== 0)
  }
}
