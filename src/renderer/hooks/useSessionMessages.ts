import { useCallback, useEffect, useRef, useState } from 'react'
import type { PendingMessageCaller, SessionMessageGrantsResult } from '@shared/session-messaging-ipc'
import { ipcErrorMessage } from '../constants/ipc-error-copy'

type Snapshot = SessionMessageGrantsResult | PendingMessageCaller[]

export function useSessionMessages<T extends Snapshot>(read: () => Promise<T>) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<string>()
  const sequence = useRef(0)
  const reload = useCallback(async () => {
    const id = ++sequence.current
    try {
      const next = await read()
      if (sequence.current !== id) return
      setData(next)
      setError(undefined)
    } catch (cause) {
      if (sequence.current !== id) return
      setError(ipcErrorMessage(cause))
    }
  }, [read])

  useEffect(() => {
    const unsubscribe = window.scry?.onDataUpdated?.(event => {
      if (event.kind === 'session_messaging' || event.kind === 'resynchronize') void reload()
    })
    void reload()
    return () => { sequence.current++; unsubscribe?.() }
  }, [reload])

  useEffect(() => {
    if (!data) return
    const rows: readonly { expiresAt: number }[] = Array.isArray(data) ? data : data.requests
    if (!rows.length) return
    const deadline = rows.reduce((at, row) => Math.min(at, row.expiresAt), Infinity)
    const timer = window.setTimeout(() => void reload(), Math.max(1, deadline - Date.now()))
    return () => window.clearTimeout(timer)
  }, [data, reload])
  return { data, error, reload }
}

const readCallers = () => window.scry.sessionMessagingPendingCallers()

export function usePendingCallers() {
  return useSessionMessages(readCallers).data ?? []
}
