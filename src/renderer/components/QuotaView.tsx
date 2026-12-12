import { useEffect, useState } from 'react'
import type { AgentQuota, QuotaWindow } from '@shared/agent-quota'
import { PROVIDER_LABELS } from '@shared/provider'
import { QUOTA_COPY as copy } from '../constants/quota-copy'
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
      <span>{label}</span><span title={stamp.format(resetAt)}>{copy.expired}</span><span>{copy.stale}</span>
    </div>
  }
  const percent = remainingPercent ?? (remaining != null && total != null && total > 0 ? remaining / total * 100 : undefined)
  const low = percent != null ? percent <= 10 : remaining === 0
  const units = remaining != null && [
    number.format(remaining), total != null && `/ ${number.format(total)}`, unit
  ].filter(Boolean).join(' ')
  return <div className={`quota-row${low ? ' is-low' : ''}`}>
    <span className="quota-label">
      {label}
      {low && <span role="img" aria-label={copy.low} title={copy.low}><Icon name="alert" /></span>}
    </span>
    <span className="quota-reset" title={resetAt != null ? stamp.format(resetAt) : undefined}>
      {resetAt != null ? countdown(resetAt - now) : copy.missing}
    </span>
    <div className="quota-value">
      {percent != null && <span className="quota-track" aria-hidden="true">
        <span style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
      </span>}
      <span>{percent != null ? formatPercent(percent) : units || copy.missing}</span>
      {percent != null && units && <small>{units}</small>}
    </div>
  </div>
}

function QuotaGroup({ quota, now }: { quota: AgentQuota; now: number }) {
  const [open, setOpen] = useState(true)
  const name = PROVIDER_LABELS[quota.providerId]
  const profile = quota.profileName ?? quota.agentProfileId
  return <section className="quota-group">
    <h2>
      <Button variant="quiet" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ProviderGlyph provider={quota.providerId} />
        <strong>{copy.agent(name, profile)}</strong>
        {quota.status !== 'unavailable' && quota.plan && <span>{quota.plan}</span>}
        {quota.status !== 'unavailable' && <time className="quota-source" title={copy.observed(quota.source, stamp.format(quota.observedAt))}>
          {stamp.format(quota.observedAt)}
        </time>}
        <Icon name={open ? 'chevronDown' : 'chevronRight'} />
      </Button>
    </h2>
    <Disclosure open={open}>
      {() => <div className="quota-block">
        {quota.status !== 'unavailable' && quota.windows.map((entry, index) =>
          <QuotaRow key={index} entry={entry} now={now} />
        )}
        {(quota.status !== 'available' || quota.reason) && <div className="quota-reason">
          <Icon name="info" />
          <span>
            {quota.status === 'unavailable' ? copy.unavailable : copy.partial}
            {quota.reason && ` · ${quota.reason}`}
          </span>
        </div>}
      </div>}
    </Disclosure>
  </section>
}

export function QuotaGroups({ quotas, now }: { quotas: AgentQuota[]; now: number }) {
  if (!quotas.length) return <Notice>{copy.empty}</Notice>
  return <>
    <div className="quota-row quota-columns">
      <span>{copy.period}</span><span>{copy.reset}</span><span>{copy.remaining}</span>
    </div>
    {quotas.map(quota => <QuotaGroup key={`${quota.providerId}:${quota.agentProfileId ?? ''}`} quota={quota} now={now} />)}
  </>
}

type Query =
  | { status: 'loading'; previous?: AgentQuota[] }
  | { status: 'ready'; quotas: AgentQuota[]; checkedAt: number }
  | { status: 'error' }

export function QuotaView() {
  const [query, setQuery] = useState<Query>({ status: 'loading' })
  const [now, setNow] = useState(Date.now)
  const loading = query.status === 'loading'
  const quotas = query.status === 'ready' ? query.quotas : query.status === 'loading' ? query.previous : undefined
  useEffect(() => {
    if (!loading) return
    let cancelled = false
    async function read() {
      try {
        const values = await window.scry.agentQuotas()
        if (cancelled) return
        const checkedAt = Date.now()
        setNow(checkedAt)
        setQuery({ status: 'ready', quotas: values, checkedAt })
      } catch {
        if (!cancelled) setQuery({ status: 'error' })
      }
    }
    void read()
    return () => { cancelled = true }
  }, [loading])
  useEffect(() => {
    if (!quotas) return
    const next = quotas.flatMap(q => q.status === 'unavailable' ? [] :
      q.windows.flatMap(entry => entry.resetAt && entry.resetAt > now ? [entry.resetAt - now] : []))
    if (!next.length) return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(60_000, ...next))
    return () => window.clearTimeout(timer)
  }, [quotas, now])
  return <>
    <header className="topbar compact"><div className="tb-thread"><Icon name="laptop" /><b>{copy.local}</b></div></header>
    <main className="main-content main-content--single">
      <div className="quota-page">
        <div className="quota-sheet">
          <div className="quota-header">
            <h1>{copy.title}</h1>
            <span role="status">{loading ? copy.refreshing : query.status === 'ready' && copy.checked(clock.format(query.checkedAt))}</span>
            <IconButton label={copy.refresh} disabled={loading} aria-busy={loading}
              onClick={() => setQuery({ status: 'loading', previous: quotas })}>
              <TurningIcon busy={loading} />
            </IconButton>
          </div>
          {query.status === 'error' && <Notice tone="bad" role="alert">{copy.failed}</Notice>}
          {quotas ? <QuotaGroups quotas={quotas} now={now} /> : <DelayedSkeletonRows rows={6} label={copy.loading} loading={loading} />}
        </div>
      </div>
    </main>
  </>
}
