import { useCallback, useEffect, useRef, useState } from 'react'
import type { ProjectChatSnapshot } from '@shared/project-chat'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { PROJECT_CHAT_COPY } from '../constants/project-chat-copy'
import { observeProjectChat, verifyProjectChat, type ProjectChatRead } from '../project-chat'

export interface ProjectChatTasksQuery {
  cwd: string
  rootId: string
  connectionId?: string
}

/**
 * Read the fixed project main's managed delegation tasks without creating a
 * main conversation: callers only pass a rootId that already exists in the
 * host's catalog or a verified project task list.
 */
export function useProjectChatTasks(query?: ProjectChatTasksQuery) {
  const [stored, setStored] = useState<{ key: string; result: ProjectChatRead }>()
  const refreshRef = useRef<() => void>()
  const connectionId = query?.connectionId
  const cwd = query?.cwd
  const rootId = query?.rootId
  const key = query && cwd && rootId ? JSON.stringify([connectionId ?? null, cwd, rootId]) : undefined

  useEffect(() => {
    if (!key || !cwd || !rootId) {
      setStored(undefined)
      refreshRef.current = undefined
      return
    }
    const currentKey = key
    const target = { cwd, rootId }
    setStored(undefined)
    const api = window.scry
    const read = async (): Promise<ProjectChatSnapshot> => {
      if (connectionId) {
        if (typeof api.desktopRemote?.projectChat !== 'function') throw new Error(PROJECT_CHAT_COPY.unsupported)
        return verifyProjectChat(await api.desktopRemote.projectChat(connectionId, { ...target }), target)
      }
      if (!api.conversations?.projectChat) throw new Error(PROJECT_CHAT_COPY.unsupported)
      return verifyProjectChat(await api.conversations.projectChat(target), target)
    }
    const observer = observeProjectChat(read, result => setStored({ key: currentKey, result }))
    refreshRef.current = observer.refresh
    const changed = (): void => { if (!document.hidden) void observer.refresh() }
    let timer: number | undefined
    const scheduled = (): void => {
      if (document.hidden || timer !== undefined) return
      timer = window.setTimeout(() => { timer = undefined; changed() }, 250)
    }
    const subscriptions = [
      api.onDataUpdated?.(scheduled),
      api.onCollaborationChanged?.(scheduled),
      api.onQuestionAttention?.(scheduled),
      api.onQuestionClosed?.(scheduled),
      api.onTurnDone?.(scheduled),
      api.onError?.(scheduled),
      api.onBackgroundWork?.(scheduled),
      ...(connectionId ? [api.onDesktopRemoteUpdate?.(update => {
        if (update.connectionId === connectionId) scheduled()
      })] : [])
    ]
    window.addEventListener('focus', changed)
    document.addEventListener('visibilitychange', changed)
    return () => {
      observer.close()
      refreshRef.current = undefined
      if (timer !== undefined) window.clearTimeout(timer)
      subscriptions.forEach(unsubscribe => unsubscribe?.())
      window.removeEventListener('focus', changed)
      document.removeEventListener('visibilitychange', changed)
    }
  }, [key, connectionId, cwd, rootId])

  const result = key && stored?.key === key ? stored.result : undefined
  const snapshot = result && 'snapshot' in result ? result.snapshot : undefined
  const error = result && 'error' in result ? ipcErrorMessage(result.error) : undefined
  return {
    snapshot,
    error,
    loading: Boolean(key) && !result,
    refresh: useCallback(() => refreshRef.current?.(), [])
  }
}
