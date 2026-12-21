import { useState, type ReactNode } from 'react'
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

function QuotaGroup({ quota, now, open, onToggle }: { quota: DisplayedQuota; now: number; open: boolean; onToggle: () => void }) {
  const name = PROVIDER_LABELS[quota.providerId]
  return <section className="quota-group">
    <h2>
      <Button variant="quiet" aria-expanded={open} onClick={onToggle}>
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

export function QuotaGroups({ quotas, now }: { quotas: AgentQuota[]; now: number }) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set())
  const [unavailableChoice, setUnavailableChoice] = useState<boolean | null>(null)
  if (!quotas.length) return <Notice>{copy.empty}</Notice>
  const groups = quotas.filter((quota): quota is DisplayedQuota => quota.status !== 'unavailable')
  const unavailable = quotas.filter(quota => quota.status === 'unavailable')
  const unavailableOpen = unavailableChoice ?? groups.length === 0
  const toggleGroup = (providerId: string) => setCollapsed(previous => {
    const next = new Set(previous)
    if (next.has(providerId)) next.delete(providerId)
    else next.add(providerId)
    return next
  })
  return <>
    {groups.map(quota => <QuotaGroup key={quota.providerId} quota={quota} now={now}
      open={!collapsed.has(quota.providerId)} onToggle={() => toggleGroup(quota.providerId)} />)}
    {unavailable.length > 0 && <details className="quota-unavailable" open={unavailableOpen}>
      <summary onClick={event => { event.preventDefault(); setUnavailableChoice(!unavailableOpen) }}>{copy.unavailableAgents(unavailable.length)}</summary>
      {unavailable.map(quota => <div className="quota-reason" key={quota.providerId}>
        <ProviderGlyph provider={quota.providerId} />
        <span><strong>{quota.providerId === 'pi' ? copy.piLocal : PROVIDER_LABELS[quota.providerId]}</strong> · {quota.reason}</span>
      </div>)}
    </details>}
  </>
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
