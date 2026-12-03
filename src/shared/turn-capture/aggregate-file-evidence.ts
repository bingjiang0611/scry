import { createHash } from 'node:crypto'
import { captureToolContent } from './tool-content.js'
import { type TraceEvent } from '../trace.js'
import { type TurnModelSegment } from '../turn-record.js'
import type { DiffOmissionCode } from '../turn-record-contracts.js'

export function hash(text: string | Uint8Array): string {
  return `sha256:${createHash('sha256').update(text).digest('hex')}`
}

export type TurnFileStatus = 'succeeded' | 'failed' | 'rejected' | 'unknown'

export const READ_ONLY_NON_MUTATING_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'glob',
  'grep',
  'grep_search',
  'find_by_name',
  'find',
  'search',
  'search_files',
  'ls',
  'list_dir',
  'list_files',
  'dir',
  'web_search',
  'websearch',
  'web_fetch',
  'webfetch',
  'fetch',
  'todo_read',
  'todoread',
  'read_resource',
  'list_resources'
])

export function fileStatusOf(event: TraceEvent, result: TraceEvent | undefined): TurnFileStatus {
  if (result) {
    if (typeof result.runtimeMetadata?.denialResolution === 'string') return 'rejected'
    return result.isError ? 'failed' : 'succeeded'
  }
  if (event.isError === true) return 'failed'
  if (event.isError === false) return 'succeeded'
  return 'unknown'
}

export function strongerFileStatus(left: TurnFileStatus, right: TurnFileStatus): TurnFileStatus {
  const rank: Record<TurnFileStatus, number> = { succeeded: 3, rejected: 2, failed: 1, unknown: 0 }
  return rank[right] > rank[left] ? right : left
}

export function modelSegmentsFrom(events: TraceEvent[]): TurnModelSegment[] {
  const output: TurnModelSegment[] = []
  const eventOrder = new Map(events.map((event, index) => [event, index]))
  let run: TraceEvent[] = []
  let runKey: string | undefined

  const flush = (): void => {
    if (!run.length) return
    const first = run[0]
    const kind = first.stage === 'thinking' ? 'thinking' : 'text'
    const deltas = kind === 'text'
      ? run.filter((event) => event.stage === 'text_delta').map((event) => event.text ?? '').join('')
      : ''
    const authoritativeEvent = kind === 'text'
      ? [...run].reverse().find((event) =>
          event.stage === 'text' && event.runtimeMetadata?.replacesStreamedText === true
        )
      : undefined
    const bodyEvents = kind === 'thinking'
      ? run.filter((event) => !!event.thinking)
      : authoritativeEvent
        ? [authoritativeEvent]
        : run.filter((event) => !(event.stage === 'text' && deltas && event.text === deltas) && !!event.text)
    const fullText = kind === 'thinking'
      ? bodyEvents.map((event) => event.thinking ?? '').join('')
      : bodyEvents.map((event) => event.text ?? '').join('')
    const contentRefs = bodyEvents
      .map((event) => event.modelContent?.contentRef)
      .filter((ref): ref is NonNullable<typeof ref> => !!ref)
    const hasCompleteRefs = bodyEvents.length > 0 && contentRefs.length === bodyEvents.length
    const text = hasCompleteRefs
      ? captureToolContent(fullText, { source: 'model_segment_preview', maxBytes: 32 * 1024 }).content ?? ''
      : fullText
    const providerItemId = typeof first.runtimeMetadata?.codexItemId === 'string'
      ? first.runtimeMetadata.codexItemId
      : undefined
    if (text) output.push({
      order: eventOrder.get(first) ?? 0,
      at: first.ts,
      kind,
      text,
      ...(hasCompleteRefs ? { contentRefs } : {}),
      ...(first.messageId ? { messageId: first.messageId } : {}),
      ...(providerItemId ? { providerItemId } : {}),
      ...(first.parentToolUseId ? { parentId: first.parentToolUseId } : {}),
      ...(first.agentId ? { agentId: first.agentId } : {})
    })
    run = []
    runKey = undefined
  }

  for (const event of events) {
    const isText = event.kind === 'model' && ['text', 'text_delta'].includes(event.stage) && event.text != null
    const isThinking = event.kind === 'model' && event.stage === 'thinking' && event.thinking != null
    if (!isText && !isThinking) {
      flush()
      continue
    }
    const key = JSON.stringify([
      isThinking ? 'thinking' : 'text',
      event.messageId ?? null,
      event.runtimeMetadata?.codexItemId ?? null,
      event.agentId ?? null,
      event.parentToolUseId ?? null
    ])
    if (runKey !== undefined && runKey !== key) flush()
    runKey = key
    run.push(event)
  }
  flush()
  return output
}

export function patchOmissionCode(reason: string): DiffOmissionCode {
  if (reason === 'truncated') return 'patch_truncated'
  if (reason === 'budget') return 'patch_budget'
  if (reason === 'deadline') return 'patch_deadline'
  if (reason === 'policy') return 'patch_policy'
  if (reason === 'git_error') return 'patch_git_error'
  return 'patch_unavailable'
}

export function policyOmissionReason(files: Array<{ path: string; change?: string }>): { reason: string; codes: DiffOmissionCode[] } {
  const untracked = files.filter((file) => file.change === 'added')
  const other = files.length - untracked.length
  const directories = new Map<string, number>()
  for (const file of untracked) {
    const segments = file.path.split('/').filter(Boolean)
    const top = segments.length > 1 ? segments[segments.length - 2] : '.'
    directories.set(top, (directories.get(top) ?? 0) + 1)
  }
  const distribution = [...directories]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, 5)
    .map(([dir, count]) => `${dir} (${count})`)
    .join(', ')
  return {
    reason: [
      untracked.length > 0
        ? `${untracked.length} new untracked file(s) exceeded the manifest limit and keep only their path and line counts` +
          (distribution ? `; directories: ${distribution}` : '')
        : '',
      other > 0 ? `${other} file(s) excluded by capture.patchExcludeBasenames or capture.diffExclude` : ''
    ].filter(Boolean).join('; '),
    codes: [
      ...(untracked.length > 0 ? ['untracked_limit' as const] : []),
      ...(other > 0 ? ['patch_policy' as const] : [])
    ]
  }
}
