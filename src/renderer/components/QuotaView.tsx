import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { AgentQuota, QuotaWindow } from '@shared/agent-quota'
import { PROVIDER_LABELS } from '@shared/provider'
import { QUOTA_COPY as copy } from '../constants/quota-copy'
import { useAgentQuotas } from '../hooks/useAgentQuotas'
import { Disclosure } from './Disclosure'
import { ProviderGlyph } from './ProviderGlyph'
import { Button } from './primitives/Button'
import { Icon } from './primitives/Icon'
import { IconButton } from './primitives/IconButton'
import { Notice } from './primitives/Notice'
import { DelayedSkeletonRows } from './primitives/Skeleton'
import { TurningIcon } from './primitives/TurningIcon'
import './quota-view.css'

const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' })
const stamp = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 6 })

function formatPercent(value: number) {
  if (value > 0 && value < 0.1) return '<0.1%'
  if (value > 99.9 && value < 100) return '>99.9%'
  return `${Math.round(value * 10) / 10}%`
}

function countdown(ms: number) {
  const minutes = Math.ceil(ms / 60_000)
  const hours = Math.floor(minutes / 60)
  if (hours >= 24) return copy.days(Math.floor(hours / 24), hours % 24)
  if (hours) return copy.hours(hours, minutes % 60)
  return copy.minutes(minutes)
}

function QuotaRow({ entry, now }: { entry: QuotaWindow; now: number }) {
  const { label, resetAt, remainingPercent, remaining, total, unit } = entry
  if (resetAt != null && resetAt <= now) {
    return <div className="quota-row is-expired">
      <div className="quota-row-head">
        <span className="quota-label" title={label}>{label}</span>
        <span className="quota-reset" title={stamp.format(resetAt)}>{copy.expired}</span>
      </div>
      <div className="quota-row-main">
        <div className="quota-value"><span>{copy.stale}</span></div>
      </div>
    </div>
  }
  const percent = remainingPercent ?? (remaining != null && total != null && total > 0 ? remaining / total * 100 : undefined)
  const units = remaining != null && [
    number.format(remaining), total != null && `/ ${number.format(total)}`, unit
  ].filter(Boolean).join(' ')
  return <div className="quota-row">
    <div className="quota-row-head">
      <span className="quota-label" title={label}>{label}</span>
      <span className="quota-reset" title={resetAt != null ? stamp.format(resetAt) : undefined}>
        {resetAt != null ? copy.resetIn(countdown(resetAt - now)) : copy.missing}
      </span>
    </div>
    <div className="quota-row-main">
      {percent != null && <span className="quota-track" aria-hidden="true">
        <span style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
      </span>}
      <div className="quota-value">
        <strong>{percent != null ? copy.remaining(formatPercent(percent)) : units ? copy.remaining(units) : copy.missing}</strong>
        {percent != null && units && <small>{units}</small>}
      </div>
    </div>
  </div>
}

type DisplayedQuota = Exclude<AgentQuota, { status: 'unavailable' }>

function QuotaGroup({ quota, now, open, onToggle, onHeaderFocus, onHeaderBlur }: {
  quota: DisplayedQuota; now: number; open: boolean; onToggle: () => void
  onHeaderFocus: (element: HTMLElement) => void; onHeaderBlur: (element: HTMLElement) => void
}) {
  const name = PROVIDER_LABELS[quota.providerId]
  return <section className="quota-group">
    <h2>
      <Button variant="quiet" aria-expanded={open} onClick={onToggle}
        onFocus={event => onHeaderFocus(event.currentTarget)}
        onBlur={event => onHeaderBlur(event.currentTarget)}>
        <ProviderGlyph provider={quota.providerId} />
        <strong>{quota.providerId === 'pi' ? copy.piLocal : name}</strong>
        {quota.plan && <span className="quota-plan" title={quota.plan}>{quota.plan}</span>}
        <time className="quota-source" title={copy.observed(quota.source, stamp.format(quota.observedAt))}>
          {stamp.format(quota.observedAt)}
        </time>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} />
      </Button>
    </h2>
    <Disclosure open={open}>
      {() => <div className="quota-block">
        {quota.windows.map((entry, index) => <QuotaRow key={index} entry={entry} now={now} />)}
        {(quota.status !== 'available' || quota.reason) && <div className="quota-reason">
          <Icon name="info" />
          <span>{copy.partial}{quota.reason && ` · ${quota.reason}`}</span>
        </div>}
      </div>}
    </Disclosure>
  </section>
}

function UnavailableGroups({ quotas, defaultOpen, onSummaryFocus, onSummaryBlur }: {
  quotas: AgentQuota[]; defaultOpen: boolean
  onSummaryFocus: (element: HTMLElement) => void; onSummaryBlur: (element: HTMLElement) => void
}) {
  const [choice, setChoice] = useState<boolean | null>(null)
  const open = choice ?? defaultOpen
  return <details className="quota-unavailable" open={open}>
    <summary onClick={event => { event.preventDefault(); setChoice(!open) }}
      onFocus={event => onSummaryFocus(event.currentTarget)}
      onBlur={event => onSummaryBlur(event.currentTarget)}>{copy.unavailableAgents(quotas.length)}</summary>
    {quotas.map(quota => <div className="quota-reason" key={quota.providerId}>
      <ProviderGlyph provider={quota.providerId} />
      <span><strong>{quota.providerId === 'pi' ? copy.piLocal : PROVIDER_LABELS[quota.providerId]}</strong> · {quota.reason}</span>
    </div>)}
  </details>
}

export function QuotaGroups({ quotas, now }: { quotas: AgentQuota[]; now: number }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const root = useRef<HTMLDivElement>(null)
  const focused = useRef<{ kind: 'provider' | 'unavailable'; element: HTMLElement } | null>(null)
  const groups = quotas.filter((quota): quota is DisplayedQuota => quota.status !== 'unavailable')
  const unavailable = quotas.filter(quota => quota.status === 'unavailable')
  const layoutKey = quotas.map(quota => `${quota.providerId}:${quota.status}`).join('|')
  const trackFocus = (kind: 'provider' | 'unavailable') => (element: HTMLElement) => {
    focused.current = { kind, element }
  }
  const trackBlur = (element: HTMLElement) => {
    queueMicrotask(() => {
      if (focused.current?.element === element && element.isConnected) focused.current = null
    })
  }
  useEffect(() => {
    const target = focused.current
    if (!target) return
    if (target.element.isConnected) {
      if (document.activeElement !== target.element) focused.current = null
      return
    }
    focused.current = null
    if (document.activeElement && document.activeElement !== document.body) return
    const refresh = document.querySelector<HTMLElement>(`.quota-page button[aria-label="${copy.refresh}"], .quota-quick button[aria-label="${copy.refresh}"]`)
    const fallback = target.kind === 'provider'
      ? root.current?.querySelector<HTMLElement>('.quota-unavailable summary') ?? refresh
      : root.current?.querySelector<HTMLElement>('.quota-group h2 button') ?? refresh
    fallback?.focus()
  }, [layoutKey])
  if (!quotas.length) return <Notice>{copy.empty}</Notice>
  const toggleGroup = (providerId: string) => setCollapsed(previous => {
    const next = new Set(previous)
    if (next.has(providerId)) next.delete(providerId)
    else next.add(providerId)
    return next
  })
  return <div className="quota-groups" ref={root}>
    {groups.map(quota => <QuotaGroup key={quota.providerId} quota={quota} now={now}
      open={!collapsed.has(quota.providerId)} onToggle={() => toggleGroup(quota.providerId)}
      onHeaderFocus={trackFocus('provider')} onHeaderBlur={trackBlur} />)}
    {unavailable.length > 0 && <UnavailableGroups quotas={unavailable} defaultOpen={groups.length === 0}
      onSummaryFocus={trackFocus('unavailable')} onSummaryBlur={trackBlur} />}
  </div>
}

export function QuotaContent({ title, compact = false, footer }: { title: ReactNode; compact?: boolean; footer?: ReactNode }) {
  const { snapshot, status, now, failed, refresh } = useAgentQuotas()
  const loading = status === 'idle' || status === 'loading'
  const checkedAt = snapshot?.checkedAt !== undefined ? clock.format(snapshot.checkedAt) : undefined
  const metadata = loading ? checkedAt ? copy.refreshingSnapshot(checkedAt) : compact ? copy.loading : copy.refreshing
    : checkedAt ? copy.checked(checkedAt) : undefined
  return <>
    <div className="quota-header">
      {title}
      <span role="status">{metadata}</span>
      <IconButton label={copy.refresh} aria-disabled={loading} aria-busy={loading} onClick={() => { if (!loading) void refresh() }}>
        <TurningIcon busy={loading} />
      </IconButton>
    </div>
    <div className="quota-body">
      {status === 'failed' && <Notice tone="bad" size="sm" role="alert">{snapshot ? copy.failedWithSnapshot : copy.failed}</Notice>}
      {status === 'ready' && failed > 0 && <Notice tone="bad" size="sm" role="alert">{copy.partialFailed}</Notice>}
      {snapshot ? <QuotaGroups quotas={snapshot.quotas} now={now} />
        : loading && <DelayedSkeletonRows rows={compact ? 3 : 6} label={copy.loading} loading />}
    </div>
    {footer}
  </>
}

export function QuotaView() {
  return <div className="quota-page">
    <div className="quota-sheet"><QuotaContent title={<h1>{copy.title}</h1>} /></div>
  </div>
}
