import { useEffect, useState, useSyncExternalStore } from 'react'
import { QUOTA_PROVIDER_IDS, type AgentQuota, type QuotaProviderId, type QuotaWindow } from '@shared/agent-quota'
import { browserStorage } from '../browser-storage'

const MINUTE_MS = 60_000
const CACHE_KEY = 'scry.agent-quotas.v1'
const quotaProviderIds = new Set<string>(QUOTA_PROVIDER_IDS)

type Snapshot = { quotas: AgentQuota[]; checkedAt?: number }
type State = {
  status: 'idle' | 'loading' | 'ready' | 'failed'
  pending: number
  failed: number
  snapshot?: Snapshot
}

type Read = (providerId: QuotaProviderId) => Promise<AgentQuota>
const MAX_DATE_MS = 8.64e15

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS
}

function isQuotaWindow(value: unknown): value is QuotaWindow {
  if (!value || typeof value !== 'object') return false
  const window = value as Record<string, unknown>
  if (typeof window.label !== 'string') return false
  if (window.resetAt !== undefined && !isTimestamp(window.resetAt)) return false
  if (window.remainingPercent !== undefined) {
    return typeof window.remainingPercent === 'number' && Number.isFinite(window.remainingPercent)
  }
  return typeof window.remaining === 'number' && Number.isFinite(window.remaining)
    && typeof window.unit === 'string'
}

function parseQuota(value: unknown): AgentQuota | undefined {
  if (!value || typeof value !== 'object') return
  const quota = value as Record<string, unknown>
  if (typeof quota.providerId !== 'string' || !quotaProviderIds.has(quota.providerId)) return
  const providerId = quota.providerId as QuotaProviderId
  if (quota.status === 'unavailable') {
    return typeof quota.reason === 'string' ? { providerId, status: 'unavailable', reason: quota.reason } : undefined
  }
  if ((quota.status !== 'available' && quota.status !== 'partial') ||
      typeof quota.source !== 'string' || !isTimestamp(quota.observedAt) ||
      !Array.isArray(quota.windows) || !quota.windows.every(isQuotaWindow) ||
      (quota.plan !== undefined && typeof quota.plan !== 'string') ||
      (quota.reason !== undefined && typeof quota.reason !== 'string')) return
  return {
    providerId,
    status: quota.status,
    source: quota.source,
    observedAt: quota.observedAt,
    windows: quota.windows,
    ...(quota.plan !== undefined ? { plan: quota.plan } : {}),
    ...(quota.reason !== undefined ? { reason: quota.reason } : {})
  }
}

export function parseQuotaSnapshot(value: unknown): Snapshot | undefined {
  if (!value || typeof value !== 'object') return
  const { quotas, checkedAt } = value as Record<string, unknown>
  if (!Array.isArray(quotas)) return
  if (checkedAt !== undefined && !isTimestamp(checkedAt)) return
  const parsed = new Map<QuotaProviderId, AgentQuota>()
  for (const entry of quotas) {
    const quota = parseQuota(entry)
    if (quota) parsed.set(quota.providerId, quota)
  }
  const ordered = QUOTA_PROVIDER_IDS.flatMap(id => {
    const quota = parsed.get(id)
    return quota ? [quota] : []
  })
  if (!ordered.length) return
  return { quotas: ordered, ...(checkedAt !== undefined ? { checkedAt } : {}) }
}

function readCachedSnapshot(): Snapshot | undefined {
  try {
    const raw = browserStorage()?.getItem(CACHE_KEY)
    return raw ? parseQuotaSnapshot(JSON.parse(raw)) : undefined
  } catch {
    return undefined
  }
}

function persistSnapshot(snapshot: Snapshot) {
  try {
    browserStorage()?.setItem(CACHE_KEY, JSON.stringify(snapshot))
  } catch {
    // Quota rendering continues without a disk cache when storage is unavailable or full.
  }
}

export function createAgentQuotaStore(
  read: Read,
  now = Date.now,
  options: { initial?: Snapshot; persist?: (snapshot: Snapshot) => void } = {}
) {
  let state: State = {
    status: 'idle',
    pending: 0,
    failed: 0,
    ...(options.initial ? { snapshot: options.initial } : {})
  }
  let inFlight: Promise<void> | undefined
  const listeners = new Set<() => void>()
  const update = (next: State) => {
    state = next
    listeners.forEach(listener => listener())
  }
  const start = (previous: Snapshot | undefined): Promise<void> => {
    const quotas = new Map((previous?.quotas ?? []).map(quota => [quota.providerId, quota]))
    const previousCheckedAt = previous?.checkedAt
    const ids: readonly QuotaProviderId[] = QUOTA_PROVIDER_IDS
    const failedIds = new Set<QuotaProviderId>()
    let pending: number = ids.length
    let failed = 0
    const publish = () => {
      const allRejected = pending === 0 && failed === ids.length
      if (pending === 0 && !allRejected) failedIds.forEach(id => quotas.delete(id))
      const ordered = ids.flatMap(id => {
        const quota = quotas.get(id)
        return quota ? [quota] : []
      })
      const snapshot = allRejected ? previous : ordered.length ? {
        quotas: ordered,
        checkedAt: pending > 0 ? previousCheckedAt : now()
      } : undefined
      update({
        status: pending > 0 ? 'loading' : allRejected ? 'failed' : 'ready',
        pending,
        failed,
        snapshot
      })
      if (pending === 0 && failed === 0 && snapshot?.checkedAt !== undefined) options.persist?.(snapshot)
    }
    update({ status: 'loading', pending, failed: 0, snapshot: previous })
    const reads = ids.map(async (providerId) => {
      try {
        quotas.set(providerId, await read(providerId))
      } catch {
        failed += 1
        failedIds.add(providerId)
      } finally {
        pending -= 1
        publish()
      }
    })
    return Promise.all(reads).then(() => undefined)
  }
  const refresh = (): Promise<void> => {
    if (inFlight) return inFlight
    const request = start(state.snapshot)
    inFlight = request
    const settle = () => {
      if (inFlight === request) inFlight = undefined
    }
    void request.then(settle, settle)
    return request
  }
  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    refresh
  }
}

function createSharedStore() {
  return createAgentQuotaStore(async (providerId) => {
    const [quota] = await window.scry.agentQuotas(providerId)
    if (!quota) throw new Error('agent_quota_missing')
    if (quota.providerId !== providerId) throw new Error('agent_quota_provider_mismatch')
    return quota
  }, Date.now, { initial: readCachedSnapshot(), persist: persistSnapshot })
}

let sharedStore: ReturnType<typeof createAgentQuotaStore> | undefined

export function useAgentQuotas() {
  const [store] = useState(() => sharedStore ??= createSharedStore())
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const snapshot = state.snapshot
  const [now, setNow] = useState(Date.now)
  useEffect(() => { void store.refresh() }, [store])
  useEffect(() => { setNow(Date.now()) }, [snapshot])
  useEffect(() => {
    if (!snapshot) return
    const deadline = snapshot.quotas.reduce((next, quota) => quota.status === 'unavailable' ? next :
      quota.windows.reduce((earliest, { resetAt }) => resetAt != null && resetAt > now ? Math.min(earliest, resetAt) : earliest, next), Infinity)
    if (!Number.isFinite(deadline)) return
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(MINUTE_MS, Math.max(0, deadline - Date.now())))
    return () => window.clearTimeout(timer)
  }, [snapshot, now])
  return { snapshot, now, status: state.status, failed: state.failed, refresh: store.refresh }
}
