import { useEffect, useState, useSyncExternalStore } from 'react'
import { QUOTA_PROVIDER_IDS, type AgentQuota } from '@shared/agent-quota'
import type { ProviderId } from '@shared/provider'

const MINUTE_MS = 60_000

type Snapshot = { quotas: AgentQuota[]; checkedAt?: number }
type State = {
  status: 'idle' | 'loading' | 'ready' | 'failed'
  pending: number
  failed: number
  snapshot?: Snapshot
}

type Read = (providerId: ProviderId) => Promise<AgentQuota>

export function createAgentQuotaStore(read: Read, now = Date.now) {
  let state: State = { status: 'idle', pending: 0, failed: 0 }
  let inFlight: Promise<void> | undefined
  const listeners = new Set<() => void>()
  const update = (next: State) => {
    state = next
    listeners.forEach(listener => listener())
  }
  const start = (previous: Snapshot | undefined): Promise<void> => {
    const quotas = new Map((previous?.quotas ?? []).map(quota => [quota.providerId, quota]))
    const previousCheckedAt = previous?.checkedAt
    const ids = QUOTA_PROVIDER_IDS
    let pending = ids.length
    let failed = 0
    const publish = () => {
      const ordered = ids.flatMap(id => {
        const quota = quotas.get(id)
        return quota ? [quota] : []
      })
      const allRejected = pending === 0 && failed === ids.length
      update({
        status: pending > 0 ? 'loading' : allRejected ? 'failed' : 'ready',
        pending,
        failed,
        snapshot: ordered.length ? {
          quotas: ordered,
          checkedAt: pending > 0 || allRejected ? previousCheckedAt : now()
        } : undefined
      })
    }
    update({ status: 'loading', pending, failed: 0, snapshot: previous })
    const reads = ids.map(async (providerId) => {
      try {
        quotas.set(providerId, await read(providerId))
      } catch {
        failed += 1
      } finally {
        pending -= 1
        publish()
      }
    })
    return Promise.all(reads).then(() => undefined)
  }
  const refresh = (): Promise<void> => {
    if (inFlight) return inFlight
    const previous = state.status === 'idle' ? undefined : state.snapshot
    const request = start(previous)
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

export function useAgentQuotas() {
  // The CLI account can change outside Scry and supplies no stable account key.
  const [store] = useState(() => createAgentQuotaStore(async (providerId) => {
    const [quota] = await window.scry.agentQuotas(providerId)
    if (!quota) throw new Error('agent_quota_missing')
    if (quota.providerId !== providerId) throw new Error('agent_quota_provider_mismatch')
    return quota
  }))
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
