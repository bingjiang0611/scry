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
  const [result, setResult] = useState<ProjectChatRead>()
  const refreshRef = useRef<() => void>()
  const connectionId = query?.connectionId
  const cwd = query?.cwd
  const rootId = query?.rootId

  useEffect(() => {
    if (!query || !cwd || !rootId) {
      setResult(undefined)
      refreshRef.current = undefined
      return
    }
    const target = { cwd, rootId }
    setResult(undefined)
    const api = window.scry
    const read = async (): Promise<ProjectChatSnapshot> => {
      if (connectionId) {
        if (typeof api.desktopRemote?.projectChat !== 'function') throw new Error(PROJECT_CHAT_COPY.unsupported)
        return verifyProjectChat(await api.desktopRemote.projectChat(connectionId, { ...target }), target)
      }
      if (!api.conversations?.projectChat) throw new Error(PROJECT_CHAT_COPY.unsupported)
      return verifyProjectChat(await api.conversations.projectChat(target), target)
    }
    const observer = observeProjectChat(read, setResult)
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
  }, [connectionId, cwd, rootId])

  const snapshot = result && 'snapshot' in result ? result.snapshot : undefined
  const error = result && 'error' in result ? ipcErrorMessage(result.error) : undefined
  return {
    snapshot,
    error,
    loading: Boolean(query && cwd && rootId) && !result,
    refresh: useCallback(() => refreshRef.current?.(), [])
  }
}
