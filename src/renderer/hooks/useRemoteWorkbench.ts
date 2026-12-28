import { useCallback, useEffect, useState } from 'react'
import type { ProjectChatTarget, ProjectChatTask } from '@shared/project-chat'
import { animatePaneChange } from '../pane-motion'
import { RemotePromptQueueStore } from '../remote-prompt-queue'
import { bindRemoteProject, remoteWorkbenchKey } from './remote-draft-owner'
import { useDesktopConnections } from './useDesktopConnections'
import { useConnectedCatalogLoader, useRemoteCatalog, useViewedRemoteSession } from './useRemoteCatalogs'
import { useSessionRightSurfaces } from './useSessionRightSurfaces'
import type { ResizablePaneState } from './useResizablePane'
import type { AppView, RemoteTarget } from '../app-types'
import type { RightSurfaceAction } from '../right-surface'

// 远程主机的选择、右侧面板身份与重连队列都是独立于本机会话的一组状态；
export function useRemoteWorkbench({ view, surfacePane }: {
  view: AppView
  surfacePane: ResizablePaneState
}) {
  const [remoteTarget, setRemoteTarget] = useState<RemoteTarget | null>(null)
  const [remoteQueueStore] = useState(() => new RemotePromptQueueStore())
  // Native session id adopted after the first run; keeps sidebar and workbench ownership aligned.
  const [remoteAdoptedSession, setRemoteAdoptedSession] = useState<string | undefined>()
  const desktopConnections = useDesktopConnections()
  const viewedConnection = remoteTarget ? desktopConnections.connections.find(connection => connection.id === remoteTarget.connectionId) : undefined
  const selected = remoteTarget?.projectChat
  const catalog = useRemoteCatalog(remoteTarget?.connectionId ?? '')?.catalog
  const viewedSession = remoteTarget?.projectMain
    ? catalog?.sessions.find(row => row.projectMain && !row.archivedAt && row.cwd === remoteTarget.cwd &&
      row.sessionId === selected?.rootId && row.sessionId === selected.conversationId)
    : remoteTarget?.session
  useViewedRemoteSession(
    view === 'remote' ? remoteTarget?.connectionId : undefined,
    view === 'remote' ? viewedSession : undefined,
    viewedConnection?.state === 'connected'
  )
  const { connectionId, cwd, generation } = remoteTarget ?? {}
  const onProjectTargetChange = useCallback((target?: ProjectChatTarget, task?: ProjectChatTask) => {
    if (!connectionId || !cwd || generation === undefined) return
    setRemoteTarget(current => bindRemoteProject(current, { connectionId, cwd, generation }, target, task))
  }, [connectionId, cwd, generation])
  const remoteSurfaceKey = remoteWorkbenchKey(remoteTarget, remoteAdoptedSession)
  const remoteSurfaces = useSessionRightSurfaces(remoteSurfaceKey ?? 'remote:none', remoteTarget?.cwd ?? null, 'scry.remote-session-right-surfaces.v1')
  const remoteSurface = remoteSurfaces.current.state
  const [remoteWorkspaceDirty, setRemoteWorkspaceDirty] = useState(false)
  const [remoteSurfaceTarget, setRemoteSurfaceTarget] = useState<HTMLDivElement | null>(null)
  const remotePanelVisible = view === 'remote' && remoteSurface.visible && !surfacePane.collapsed
  const dispatchRemoteSurface = (action: RightSurfaceAction): void => {
    const commit = (): void => {
      if (action.type === 'open' || action.type === 'show') surfacePane.restore()
      remoteSurfaces.dispatch(action)
    }
    if (action.type === 'activate') commit()
    else animatePaneChange(commit)
  }
  useConnectedCatalogLoader(desktopConnections.connections, desktopConnections.error, desktopConnections.refreshing)
  useEffect(() => {
    if (desktopConnections.refreshing) return
    const connected = new Set(desktopConnections.error ? [] : desktopConnections.connections.filter(connection => connection.state === 'connected').map(connection => connection.id))
    remoteQueueStore.pauseDisconnected(connected)
  }, [desktopConnections.connections, desktopConnections.error, desktopConnections.refreshing, remoteQueueStore])
  return {
    remoteTarget, setRemoteTarget, remoteQueueStore, remoteAdoptedSession, setRemoteAdoptedSession, onProjectTargetChange,
    remoteSurfaces, remoteSurface, remoteSurfaceKey, remoteWorkspaceDirty, setRemoteWorkspaceDirty,
    remoteSurfaceTarget, setRemoteSurfaceTarget, remotePanelVisible, dispatchRemoteSurface, desktopConnections
  }
}
