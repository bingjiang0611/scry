import { useEffect, useState, useSyncExternalStore } from 'react'
import type { AgentQuota } from '@shared/agent-quota'

const MINUTE_MS = 60_000

type Snapshot = { quotas: AgentQuota[]; checkedAt: number }
type State =
  | { status: 'idle' }
  | { status: 'ready'; snapshot: Snapshot }
  | { status: 'loading' | 'failed'; snapshot?: Snapshot }

export function createAgentQuotaStore(read: () => Promise<AgentQuota[]>, now = Date.now) {
  let state: State = { status: 'idle' }
  let inFlight: Promise<void> | undefined
  const listeners = new Set<() => void>()
  const update = (next: State) => {
    state = next
    listeners.forEach(listener => listener())
  }
  const refresh = (): Promise<void> => {
    if (inFlight) return inFlight
    const snapshot = state.status === 'idle' ? undefined : state.snapshot
    inFlight = Promise.resolve().then(read).then(
      quotas => update({ status: 'ready', snapshot: { quotas, checkedAt: now() } }),
      () => update({ status: 'failed', snapshot })
    ).finally(() => { inFlight = undefined })
    update({ status: 'loading', snapshot })
    return inFlight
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
  const [store] = useState(() => createAgentQuotaStore(() => window.scry.agentQuotas()))
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
  const snapshot = state.status === 'idle' ? undefined : state.snapshot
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
  return { snapshot, now, status: state.status, refresh: store.refresh }
}
