import { useEffect, useState, useSyncExternalStore } from 'react'
import { sharedAgentQuotaStore } from '../agent-quotas-store'

const MINUTE_MS = 60_000

export function useAgentQuotas() {
  const [store] = useState(sharedAgentQuotaStore)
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
