import { useEffect, useLayoutEffect, useRef, useState } from 'react'





import { disclosureIsLong } from './Disclosure'
import { useOpenPresence } from '../hooks/usePresence'

import { StreamingAnswer } from '../streaming/StreamingAnswer'
import { Icon } from './primitives/Icon'
import type { TraceEvent } from '@shared/trace'





import { hookCancellationDetail } from '../format'
import type { Turn } from '../format'




const useBrowserLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export function runtimeTitleForTurn(turn: Turn): { avatar: string; label: string } {
  const event = turn.items.find((item) => item.providerId || item.runtimeProvider)
  const raw = event?.providerId ?? event?.runtimeProvider?.replace(/_(sdk|cli|server|rpc|acp)$/, '') ??
    turn.providerId ?? 'agent'
  const label = raw.charAt(0).toUpperCase() + raw.slice(1)
  return { avatar: label.charAt(0), label }
}

export function mergeToolResults(structuralItems: readonly TraceEvent[]): TraceEvent[] {
  const results = new Map<string, TraceEvent>()
  const progress = new Map<string, TraceEvent>()
  for (const e of structuralItems) {
    if (e.stage === 'tool_result' && e.toolUseId) results.set(e.toolUseId, e)
    if (e.stage === 'tool_progress' && e.toolUseId) progress.set(e.toolUseId, e)
  }
  return structuralItems
    .filter((e) => e.stage !== 'tool_result' && e.stage !== 'tool_progress')
    .map((e) => {
      const r = e.toolUseId && (e.kind === 'tool' || e.kind === 'skill' || e.kind === 'agent')
        ? results.get(e.toolUseId)
        : undefined
      if (r) {
        return {
          ...e,
          output: r.text,
          isError: r.isError ?? e.isError,
          durationMs: r.durationMs ?? e.durationMs,
          ...(r.runtimeMetadata ? { runtimeMetadata: { ...e.runtimeMetadata, ...r.runtimeMetadata } } : {})
        }
      }
      // A live tool card shows the latest bounded partial output until the final
      // tool_result arrives. Partial evidence never becomes a completion claim by itself.
      const p = e.toolUseId && (e.kind === 'tool' || e.kind === 'skill' || e.kind === 'agent')
        ? progress.get(e.toolUseId)
        : undefined
      if (!p) return e
      return {
        ...e,
        output: p.text,
        ...(p.runtimeMetadata ? { runtimeMetadata: { ...e.runtimeMetadata, ...p.runtimeMetadata } } : {})
      }
    })
}

export function coalesceAdjacentThinking(items: readonly TraceEvent[]): TraceEvent[] {
  const out: TraceEvent[] = []
  for (const event of items) {
    const previous = out[out.length - 1]
    const sameStream =
      previous?.kind === 'model' && event.kind === 'model' &&
      previous.stage === 'thinking' && event.stage === 'thinking' &&
      previous.messageId === event.messageId &&
      previous.agentId === event.agentId &&
      previous.parentToolUseId === event.parentToolUseId
    if (sameStream) {
      out[out.length - 1] = {
        ...previous,
        thinking: `${previous.thinking ?? ''}${event.thinking ?? ''}`
      }
    } else {
      out.push(event)
    }
  }
  return out
}

export function ThinkingBlock({ text, streaming = false }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(true)
  const presence = useOpenPresence(open)
  const content = useRef<HTMLDivElement | null>(null)
  const [long, setLong] = useState(() => text.split('\n').length > 40)
  const measure = (): void => { if (content.current) setLong(disclosureIsLong(content.current)) }
  useBrowserLayoutEffect(measure, [open, presence.present])
  if (!text.trim()) return null
  return (
    <details className="thinking" open={open} data-long={long || undefined}
      onToggle={event => setOpen(event.currentTarget.open)}
      onTransitionEnd={event => { if (!open && event.nativeEvent.pseudoElement === '::details-content') presence.finishNow() }}>
      <summary className="think-head" aria-expanded={open} onClick={measure}>
        <Icon name="bulb" className="think-bulb" />
        <span>思考过程</span>
        <Icon name="chevronRight" className="think-chevron motion-chevron" />
      </summary>
      {presence.present && <div className="think-text md" aria-hidden={!open || undefined}
        ref={node => { content.current = node; presence.ref(node); if (node) node.inert = !open }}>
        <StreamingAnswer text={text} active={streaming} announce={false} />
      </div>}
    </details>
  )
}

export function fmtDur(ms?: number): string {
  if (ms == null) return ''
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}

export function cancellationStatus(detail: NonNullable<ReturnType<typeof hookCancellationDetail>>): string {
  const label = detail.kind === 'timeout' ? '超时终止' : detail.kind === 'suspected-timeout' ? '疑似超时' : '已取消'
  if (detail.durationMs == null) return label
  const limit = detail.timeoutMs == null
    ? ''
    : ` / ${detail.timeoutSource === 'current-config' ? '当前配置上限' : '上限'} ${fmtDur(detail.timeoutMs)}`
  return `${label} · ${fmtDur(detail.durationMs)}${limit}`
}

export function hookCommandFromTrace(event: TraceEvent): string | undefined {
  if (event.hookCommand) return event.hookCommand
  const input = event.input as Record<string, unknown> | undefined
  return typeof input?.command === 'string' && input.command.trim() ? input.command.trim() : undefined
}

export function unsuccessfulHookStatus(event: TraceEvent): string {
  const cancellation = hookCancellationDetail(event)
  if (cancellation) return cancellationStatus(cancellation)
  const input = event.input as Record<string, unknown> | undefined
  const exitCode = event.hookExitCode ?? (typeof input?.exitCode === 'number' ? input.exitCode : undefined)
  return exitCode == null ? '执行失败' : `执行失败 · exit ${exitCode}`
}
