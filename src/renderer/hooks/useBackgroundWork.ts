import { useEffect, useState } from 'react'
import { latestBackgroundWork, type BackgroundWork } from '@shared/background-work'
import { usesPiRpcTransport } from '../rotom-provider'

/** Sidebar projection of the same snapshots archived in each run's trace. */
export function useBackgroundWork(): Readonly<Record<string, BackgroundWork>> {
  const [workByRun, setWorkByRun] = useState<Record<string, BackgroundWork>>({})
  useEffect(() => {
    let disposed = false
    const changed = new Set<string>()
    const terminal = new Set<string>()
    const revisions = new Map<string, number>()
    const update = (runId: string, work?: BackgroundWork): void => {
      const revision = revisions.get(runId)
      if (work?.revision !== undefined) {
        if (revision !== undefined && work.revision < revision) return
        revisions.set(runId, work.revision)
      }
      changed.add(runId)
      setWorkByRun((previous) => {
        const next = { ...previous }
        if (!work || (work.phase === 'inactive' && (!usesPiRpcTransport(work.providerId) || work.tasks.length === 0))) delete next[runId]
        else next[runId] = work
        return next
      })
    }
    const finish = ({ runId }: { runId: string }): void => {
      terminal.add(runId)
      setWorkByRun((previous) => {
        const current = previous[runId]
        if (!current) return previous
        if (usesPiRpcTransport(current.providerId) && current.tasks.length > 0) return previous
        const next = { ...previous }
        delete next[runId]
        return next
      })
    }
    // A kept Pi or Rotom process still owns its child work after the main turn ends. Late task,
    // delivery and UI frames remain authoritative until the process is actually released.
    const off = window.scry.onBackgroundWork?.(({ runId, work }) => {
      if (terminal.has(runId) && !usesPiRpcTransport(work.providerId)) return
      update(runId, work)
    })
    const offDone = window.scry.onTurnDone(finish)
    const offError = window.scry.onError(finish)
    void window.scry.activeRuns().then((runs) => {
      if (disposed) return
      for (const run of runs) {
        const snapshot = latestBackgroundWork(run.items)
        const work = snapshot && run.conversationId ? { ...snapshot, conversationId: run.conversationId } : snapshot
        if (!run.done && !terminal.has(run.runId) && (!changed.has(run.runId) || work?.revision !== undefined)) update(run.runId, work)
      }
    }).catch(() => { /* Missing snapshots remain unknown, never a guessed waiting state. */ })
    // Kept Pi and Rotom sessions outlive their foreground run, so activeRuns() is already empty on reload.
    void window.scry.activeBackgroundWork?.().then((entries) => {
      if (disposed) return
      for (const { runId, work } of entries) update(runId, work)
    }).catch(() => { /* An older daemon cannot answer this read; live events still arrive later. */ })
    return () => { disposed = true; off?.(); offDone(); offError() }
  }, [])
  return workByRun
}
