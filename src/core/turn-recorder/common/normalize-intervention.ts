import type { AgentIntervention, AgentQuestionPrompt } from './runtime.js'
import type { TraceEvent } from './trace.js'
import { stringValue, type NormalizeCtx } from './normalize-core.js'

const QUESTION_TOOL = 'AskUserQuestion'

const MAX_QUESTION_HEADER = 120
const MAX_QUESTION_TEXT = 2_000
const MAX_ANSWER_TEXT = 4_000

function bounded(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit - 1)}…`
}

function questionPrompts(input: unknown): AgentQuestionPrompt[] | undefined {
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : undefined
  const questions = raw?.questions
  if (!Array.isArray(questions) || questions.length === 0 || questions.length > 4) return undefined
  const prompts: AgentQuestionPrompt[] = []
  for (const value of questions) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const question = value as Record<string, unknown>
    const text = stringValue(question.question)
    const header = stringValue(question.header)
    if (!text || !header) return undefined
    const rawOptions = Array.isArray(question.options) ? question.options : []
    const options: AgentQuestionPrompt['options'] = []
    for (const option of rawOptions) {
      if (!option || typeof option !== 'object' || Array.isArray(option)) return undefined
      const entry = option as Record<string, unknown>
      const label = stringValue(entry.label)
      const description = stringValue(entry.description)
      if (!label || !description) return undefined
      options.push({
        label,
        description,
        ...(stringValue(entry.preview) ? { preview: stringValue(entry.preview) } : {})
      })
    }
    prompts.push({
      question: bounded(text, MAX_QUESTION_TEXT),
      header: bounded(header, MAX_QUESTION_HEADER),
      options,
      multiSelect: question.multiSelect === true
    })
  }
  return prompts
}

function answersOf(outerResult: Record<string, unknown> | undefined, prompts: AgentQuestionPrompt[]): Record<string, string> | undefined {
  const answers = outerResult?.answers
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return undefined
  const record = answers as Record<string, unknown>
  const result: Record<string, string> = {}
  for (const prompt of prompts) {
    const answer = record[prompt.question]
    if (typeof answer !== 'string' || !answer) return undefined
    result[prompt.question] = bounded(answer, MAX_ANSWER_TEXT)
  }
  return result
}

export function toolDenialResolution(
  outerResult: Record<string, unknown> | undefined,
  text: string
): 'user_cancelled' | 'provider_cancelled' | undefined {
  const kind = stringValue(outerResult?.toolDenialKind ?? outerResult?.tool_denial_kind)
  if (kind) {
    if (['interrupted', 'user_interrupted', 'user_rejected', 'user_denied'].includes(kind)) return 'user_cancelled'
    if (['host_cancelled', 'host_interrupted', 'policy_denied', 'denied_by_policy', 'provider_cancelled'].includes(kind)) return 'provider_cancelled'
  }
  if (/the user doesn'?t want to proceed|rejected by the user|interrupted by user|the user rejected/i.test(text)) return 'user_cancelled'
  if (/(permission|tool use|request)[^.]{0,40}(denied|cancelled) by (the )?(host|system|policy|provider)|host cancelled/i.test(text)) {
    return 'provider_cancelled'
  }
  return undefined
}

function deniedRequestPrompt(started: TraceEvent): AgentQuestionPrompt {
  const input = started.input && typeof started.input === 'object' ? started.input as Record<string, unknown> : undefined
  const tool = started.tool ?? started.name ?? 'tool'
  const target = stringValue(input?.file_path ?? input?.path ?? input?.notebook_path) ?? stringValue(input?.command)
  return {
    header: bounded(tool, MAX_QUESTION_HEADER),
    question: bounded(target ? `${tool} ${target}` : tool, MAX_QUESTION_TEXT),
    options: [],
    multiSelect: false
  }
}

export interface TranscriptInterventionResult {
  intervention?: AgentIntervention
  gap?: string
}

export function transcriptIntervention(args: {
  ctx: NormalizeCtx
  started: TraceEvent | undefined
  toolUseId: string
  isError: boolean
  outerResult: Record<string, unknown> | undefined
  text: string
}): TranscriptInterventionResult {
  const { ctx, started, toolUseId, outerResult } = args
  if (!started) return {}
  const openedMs = Date.parse(started.ts)
  const closedMs = Date.parse(ctx.now())
  if (!Number.isFinite(openedMs) || !Number.isFinite(closedMs) || closedMs < openedMs) return {}
  const openedAt = new Date(openedMs).toISOString()
  const closedAt = new Date(closedMs).toISOString()
  const durationMs = closedMs - openedMs
  const denial = toolDenialResolution(outerResult, args.text)

  if (started.tool === QUESTION_TOOL || started.name === QUESTION_TOOL) {
    const prompts = questionPrompts(started.input)
    if (!prompts) return { gap: 'a question was asked but its prompts could not be read, so no intervention was recorded' }
    const answers = answersOf(outerResult, prompts)
    const base = {
      source: 'provider_transcript_question',
      request: {
        runId: ctx.runId,
        questionId: toolUseId,
        ...(ctx.providerId ? { providerId: ctx.providerId } : {}),
        questionKind: 'clarification' as const,
        source: 'provider_transcript_question',
        questions: prompts
      },
      openedAt,
      closedAt,
      durationMs
    }
    if (answers) {
      return {
        intervention: {
          kind: 'clarification',
          ...base,
          resolution: 'answered',
          response: { runId: ctx.runId, questionId: toolUseId, behavior: 'answered', answers }
        }
      }
    }
    if (denial) {
      return {
        intervention: {
          kind: 'clarification',
          ...base,
          resolution: denial,
          response: { runId: ctx.runId, questionId: toolUseId, behavior: 'cancelled' }
        }
      }
    }
    return { gap: 'a question was asked but neither its answers nor a cancellation were observed' }
  }

  if (!args.isError || !denial) return {}
  return {
    intervention: {
      kind: 'permission',
      source: 'provider_transcript_tool_denial',
      resolution: denial,
      request: {
        runId: ctx.runId,
        questionId: toolUseId,
        ...(ctx.providerId ? { providerId: ctx.providerId } : {}),
        questionKind: 'permission',
        source: 'provider_transcript_tool_denial',
        questions: [deniedRequestPrompt(started)]
      },
      response: { runId: ctx.runId, questionId: toolUseId, behavior: 'cancelled' },
      openedAt,
      closedAt,
      durationMs
    }
  }
}
