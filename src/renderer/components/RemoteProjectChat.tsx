import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ProjectChatSnapshot, ProjectChatTarget, ProjectChatTask } from '@shared/project-chat'
import { PROJECT_CHAT_COPY as copy } from '../constants/project-chat-copy'
import { REMOTE_PROJECT_CHAT_COPY as remote } from '../constants/remote-project-chat-copy'
import { REMOTE_ACCESS_COPY } from '../constants/remote-copy'
import { refreshDesktopConnections } from '../desktop-connections-store'
import { useDesktopConnections } from '../hooks/useDesktopConnections'
import { refreshRemoteCatalog } from '../remote-catalog-store'
import { bridge } from './DesktopRemote'
import { RemoteChat, type RemoteChatProps } from './RemoteChat'
import { POLL_MS } from './RemoteChatShared'
import { Button } from './primitives/Button'
import { Notice } from './primitives/Notice'
import { DelayedSkeletonRows } from './primitives/Skeleton'

export interface OpenRemoteProject {
  target: ProjectChatTarget
  snapshot: ProjectChatSnapshot
  task?: ProjectChatTask
  error?: string
  refresh: () => void
  select: (task?: ProjectChatTask) => void
}

export function projectReadError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (/unknown_op|unsupported|invalid_request|protocol_host_older/.test(message)) return copy.unsupported
  if (/invalid_project_chat_target|execution_target_binding_changed/.test(message)) return copy.missing
  return remote.failed
}

export async function retryRemoteProject(connected: boolean, read?: () => void): Promise<void> {
  if (connected && read) await read()
  else await refreshDesktopConnections()
}

export function RemoteProjectChat({ requestedRootId, initialTask, ...props }: Omit<RemoteChatProps, 'session' | 'preparedHistory' | 'project'> & {
  requestedRootId?: string
  initialTask?: ProjectChatTask
}) {
  const { connectionId, cwd, onProjectTargetChange } = props
  const api = bridge()
  const { connections, error: connectionError } = useDesktopConnections()
  const connection = connections.find(item => item.id === connectionId)
  const connected = !connectionError && connection?.state === 'connected'
  const [snapshot, setSnapshot] = useState<ProjectChatSnapshot>()
  const [selected, setSelected] = useState<ProjectChatTask | undefined>(initialTask)
  const [error, setError] = useState<string>()
  const [connecting, setConnecting] = useState(false)
  const root = useRef(requestedRootId)
  const refreshRef = useRef<() => void>()
  const refresh = useCallback(() => retryRemoteProject(connected, refreshRef.current), [connected])
  useEffect(() => {
    if (!connected) { setError(remote.disconnected); return }
    if (typeof api.projectChat !== 'function' || typeof api.projectHistory !== 'function') {
      setError(copy.unsupported)
      return
    }
    let cancelled = false
    let reading = false
    let dirty = false
    const read = async () => {
      if (cancelled || document.hidden) return
      if (reading) { dirty = true; return }
      reading = true
      try {
        const next = await api.projectChat(connectionId, { cwd, ...(root.current ? { rootId: root.current } : {}) })
        if (cancelled) return
        root.current = next.rootId
        setSnapshot(next)
        setError(undefined)
      } catch (reason) {
        if (!cancelled) setError(projectReadError(reason))
      } finally {
        reading = false
        if (dirty && root.current) { dirty = false; void read() }
      }
    }
    refreshRef.current = read
    const changed = () => { if (!document.hidden) void read() }
    let scheduled: number | undefined
    const unsubscribe = window.scry.onDesktopRemoteUpdate?.(update => {
      if (update.connectionId !== connectionId || !root.current || document.hidden || scheduled !== undefined) return
      // Streaming runs may publish many deltas per second. Coalesce their task reads.
      if (update.runs || update.history || update.stale || update.catalog) scheduled = window.setTimeout(() => {
        scheduled = undefined
        changed()
      }, POLL_MS)
    })
    window.addEventListener('focus', changed)
    document.addEventListener('visibilitychange', changed)
    void read()
    return () => {
      cancelled = true
      window.clearTimeout(scheduled)
      refreshRef.current = undefined
      unsubscribe?.()
      window.removeEventListener('focus', changed)
      document.removeEventListener('visibilitychange', changed)
    }
  }, [api, connectionId, cwd, connected])
  const target = useMemo(() => snapshot && ({
    rootId: snapshot.rootId, conversationId: selected?.conversationId ?? snapshot.rootId
  }), [snapshot?.rootId, selected])
  const task = selected && snapshot?.tasks.find(item => item.conversationId === selected.conversationId &&
    item.taskId === selected.taskId && item.parentRunId === selected.parentRunId)
  const projectError = selected && snapshot && !task ? copy.changed : error
  useLayoutEffect(() => {
    const nextTarget = connected && !projectError ? target : undefined
    onProjectTargetChange?.(nextTarget, nextTarget ? selected : undefined)
    return () => onProjectTargetChange?.(undefined)
  }, [connected, projectError, target, selected, onProjectTargetChange])
  const connect = async () => {
    setConnecting(true)
    try {
      await api.connect(connectionId)
      await refreshDesktopConnections()
      await refreshRemoteCatalog(connectionId)
    } catch { setError(remote.failed) }
    finally { setConnecting(false) }
  }
  if (!snapshot || !target) {
    if (!error && connected) return <DelayedSkeletonRows loading rows={3} label={remote.opening} />
    return <Notice role="alert" tone="warn" action={!connectionError && connection?.state === 'disconnected'
      ? <Button size="sm" disabled={connecting} onClick={() => void connect()}>{remote.connect}</Button>
      : <Button size="sm" onClick={refresh}>{REMOTE_ACCESS_COPY.retry}</Button>}
    >{connectionError ? REMOTE_ACCESS_COPY.hostsReadFailed : error ?? remote.disconnected}</Notice>
  }
  return <RemoteChat key={target.conversationId} {...props}
    project={{ target, snapshot, task: task ?? selected, error: projectError, refresh, select: setSelected }} />
}
