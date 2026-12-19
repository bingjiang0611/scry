import { useCallback, useMemo, useState } from 'react'
import type { HostQueueActions } from '../components/chat-view/HostQueuePanel'
import type { HostQueueState } from './useHostQueue'
import { HOST_QUEUE_COPY } from '../constants/host-queue-copy'

/**
 * D1: the queue's own writes. Every one of them is a host call that answers with a receipt; the hook
 * asks for a re-read afterwards instead of moving a local list, so the panel only ever shows what the
 * host said. An entry whose text the host no longer holds inline says so instead of acting on a
 * preview — editing a preview would silently truncate the user's message.
 */
export function useHostQueueWrites(input: {
  state: HostQueueState
  sessionId: string | null
  /** Bumps the queue read after a write; the host is the source of the new order. */
  refresh: () => void
  /** Puts a queued entry's exact text in the composer so the normal send saves it back. */
  beginEdit: (runId: string, text: string) => void
  /** D1: the host holds the entry, asks the live run, then applies its answer. */
  steerQueued: (runId: string, liveRunId: string, messageId: string) =>
    Promise<{ ok: boolean; reason?: string; outcome?: 'accepted' | 'rejected' | 'unknown' | 'refused' }>
  /** D1: an unknown receipt goes back to the queue on the user's word. */
  requeueQueued: (runId: string) => Promise<{ ok: boolean; reason?: string }>
  setError: (message: string | null) => void
  /** The live run a steer is aimed at; absent means the host will refuse with `no_live_run`. */
  liveRunId: () => string | null
}): HostQueueActions & { error: string | null } {
  const { state, sessionId, refresh, beginEdit, steerQueued, requeueQueued, setError, liveRunId } = input
  const [busyRunId, setBusyRunId] = useState<string | null>(null)
  const [error, setLocalError] = useState<string | null>(null)

  const fail = useCallback((message: string) => {
    setLocalError(message)
    setError(message)
  }, [setError])

  const entryText = useCallback((runId: string): string | null => {
    if (state.status !== 'ready') return null
    return state.items.find((item) => item.runId === runId)?.promptText ?? null
  }, [state])

  const order = useMemo(() => (state.status === 'ready' ? state.items.map((item) => item.runId) : []), [state])

  const move = useCallback((runId: string, direction: -1 | 1) => {
    if (!sessionId || order.length < 2) return
    const from = order.indexOf(runId)
    const to = from + direction
    if (from < 0 || to < 0 || to >= order.length) return
    const next = [...order]
    const [moved] = next.splice(from, 1)
    next.splice(to, 0, moved!)
    const reorder = window.scry.reorderQueuedRun
    if (typeof reorder !== 'function') { fail(HOST_QUEUE_COPY.stalePreload); return }
    setLocalError(null)
    setBusyRunId(runId)
    void reorder({ sessionId, order: next }).then(
      (answer) => {
        setBusyRunId(null)
        if (!answer.ok) { fail(HOST_QUEUE_COPY.writeRefused(answer.reason ?? '')); return }
        setError(null)
        refresh()
      },
      (reason: unknown) => { setBusyRunId(null); fail(HOST_QUEUE_COPY.writeRefused(reasonText(reason))) }
    )
  }, [sessionId, order, refresh, fail, setError])

  const edit = useCallback((runId: string) => {
    const text = entryText(runId)
    if (text === null) { fail(HOST_QUEUE_COPY.editNeedsBody); return }
    setLocalError(null)
    setError(null)
    beginEdit(runId, text)
  }, [entryText, beginEdit, fail, setError])

  const saveEdit = useCallback(async (runId: string, text: string): Promise<boolean> => {
    const prompt = text.trim()
    if (!prompt) return false
    const editQueuedRun = window.scry.editQueuedRun
    if (typeof editQueuedRun !== 'function') { fail(HOST_QUEUE_COPY.stalePreload); return false }
    setLocalError(null)
    setBusyRunId(runId)
    try {
      const answer = await editQueuedRun({ runId, prompt })
      setBusyRunId(null)
      if (!answer.ok) { fail(HOST_QUEUE_COPY.writeRefused(answer.reason ?? '')); return false }
      setError(null)
      refresh()
      return true
    } catch (reason: unknown) {
      setBusyRunId(null)
      fail(HOST_QUEUE_COPY.writeRefused(reasonText(reason)))
      return false
    }
  }, [refresh, fail, setError])

  const steer = useCallback((runId: string) => {
    setLocalError(null)
    setBusyRunId(runId)
    void steerQueued(runId, liveRunId() ?? '', runId).then(
      (answer) => {
        setBusyRunId(null)
        // The host recorded a receipt either way, so the panel is re-read even when the steer was not
        // accepted: an unanswered steer leaves the entry held, which is a state, not an error.
        refresh()
        if (answer.ok) { setError(null); return }
        if (answer.outcome === 'unknown') { fail(HOST_QUEUE_COPY.steerUnknown); return }
        fail(HOST_QUEUE_COPY.steerRejected(answer.reason ?? ''))
      },
      (reason: unknown) => { setBusyRunId(null); fail(reasonText(reason)) }
    )
  }, [steerQueued, liveRunId, refresh, fail, setError])

  const requeue = useCallback((runId: string) => {
    setLocalError(null)
    setBusyRunId(runId)
    void requeueQueued(runId).then(
      (answer) => {
        setBusyRunId(null)
        if (!answer.ok) { fail(HOST_QUEUE_COPY.writeRefused(answer.reason ?? '')); return }
        setError(null)
        refresh()
      },
      (reason: unknown) => { setBusyRunId(null); fail(reasonText(reason)) }
    )
  }, [requeueQueued, refresh, fail, setError])

  const remove = useCallback((runId: string) => {
    setLocalError(null)
    setBusyRunId(runId)
    // D1: deleting is the host's own queue write. The device stop only knows ledger runs, so a queued
    // entry whose receipt is unknown came back as "not running" — the panel kept it, and the queue
    // behind it never moved.
    const removeQueuedRun = window.scry.removeQueuedRun
    // An older preload has no such call; saying so beats leaving the row stuck on "正在删除".
    if (typeof removeQueuedRun !== 'function') { setBusyRunId(null); fail(HOST_QUEUE_COPY.stalePreload); return }
    void removeQueuedRun(runId).then(
      (answer) => {
        setBusyRunId(null)
        if (!answer.ok) { fail(HOST_QUEUE_COPY.writeRefused(answer.reason ?? 'remove_rejected')); return }
        setError(null)
        refresh()
      },
      (reason: unknown) => { setBusyRunId(null); fail(reasonText(reason)) }
    )
  }, [refresh, fail, setError])

  return { busyRunId, entryText, move, edit, saveEdit, steer, requeue, remove, error }
}

function reasonText(reason: unknown): string {
  if (reason instanceof Error) return reason.message
  return typeof reason === 'string' ? reason : '未知原因'
}
