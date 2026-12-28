import type { RemoteSessionRef } from '@shared/desktop-remote'
import type { ProjectChatTask } from '@shared/project-chat'
import type { OpenProjectChat } from './project-chat'
import type { ProjectMeta } from './env'
import type { RemotePromptQueueStore } from './remote-prompt-queue'
import type { AppView, RemoteTarget } from './app-types'
import { remoteDraftKey } from './components/RemoteChat'
import { useEventCallback } from './hooks/useEventCallback'
import { openFleetSession, requestFleetEntry } from './fleet-store'

export interface AppSidebarActionsContext {
  startNewConversation: () => Promise<void>
  openRemoteLocation: (connectionId: string, cwd: string, session?: RemoteSessionRef, projectMain?: boolean, projectTask?: { rootId: string; task: ProjectChatTask }, rootId?: string) => void
  openProjectChat: OpenProjectChat
  remoteQueueStore: RemotePromptQueueStore
  view: AppView
  remoteTarget: RemoteTarget | null
  remoteAdoptedSession?: string
  pickSession: (...args: [string, string, import('@shared/provider').SessionProviderId, string?, string?, string?, string?, string?]) => Promise<void>
  togglePinSession: (...args: Parameters<ReturnType<typeof import('./app-session-actions').createSessionActions>['togglePinSession']>) => Promise<void>
  archiveSession: (...args: Parameters<ReturnType<typeof import('./app-session-actions').createSessionActions>['archiveSession']>) => Promise<void>
  renameSession: (...args: Parameters<ReturnType<typeof import('./app-session-actions').createSessionActions>['renameSession']>) => Promise<void>
  togglePinConversation: (conversation: import('@shared/conversation-api').ConversationSummary) => Promise<void>
  archiveConversation: (conversation: import('@shared/conversation-api').ConversationSummary) => Promise<void>
  renameConversation: (conversation: import('@shared/conversation-api').ConversationSummary, title: string) => Promise<void>
  newConversationInProject: (cwd: string) => Promise<void>
  pickConversation: (conversation: import('@shared/conversation-api').ConversationSummary) => void
  toggleProjectPin: (project: ProjectMeta) => Promise<void>
  renameProject: (project: ProjectMeta, name: string) => Promise<void>
  removeProject: (project: ProjectMeta) => Promise<void>
  undoArchive: () => Promise<void>
  changeView: (view: AppView) => boolean
  openSkills: () => void
  openMcp: () => void
  openMetaPrompts: () => void
  setSettingsTab: (tab: import('./components/Modals').SettingsTab | null) => void
}

export function useAppSidebarActions(context: AppSidebarActionsContext) {
  const { startNewConversation, openRemoteLocation, remoteQueueStore, view, remoteTarget, remoteAdoptedSession, pickSession,
    togglePinSession, archiveSession, renameSession, togglePinConversation, archiveConversation, renameConversation,
    newConversationInProject, openProjectChat, pickConversation, toggleProjectPin, renameProject,
    removeProject, undoArchive, changeView, openSkills, openMcp, openMetaPrompts, setSettingsTab } = context

  const sidebarActions = {
    onNewChat: useEventCallback(startNewConversation),
    onPickRemoteSession: useEventCallback((connectionId: string, remoteSession: RemoteSessionRef) => openRemoteLocation(connectionId, remoteSession.cwd, remoteSession)),
    onNewRemoteProjectChat: useEventCallback((connectionId: string, remoteCwd: string) => openRemoteLocation(connectionId, remoteCwd)),
    onOpenRemoteProjectChat: useEventCallback((connectionId: string, remoteCwd: string, rootId?: string) => openRemoteLocation(connectionId, remoteCwd, undefined, true, undefined, rootId)),
    onOpenRemoteProjectTask: useEventCallback((connectionId: string, remoteCwd: string, rootId: string, task: ProjectChatTask & { conversationId: string }) => {
      openRemoteLocation(connectionId, remoteCwd, undefined, true, { rootId, task })
    }),
    onArchiveRemoteSession: useEventCallback((connectionId: string, remoteSession: RemoteSessionRef) => {
      remoteQueueStore.clearSession(remoteDraftKey(connectionId, remoteSession.cwd, remoteSession.externalSessionId))
    }),
    onArchivedRemoteSession: useEventCallback((connectionId: string, remoteSession: RemoteSessionRef) => {
      if (view === 'remote' && remoteTarget?.connectionId === connectionId && remoteTarget.cwd === remoteSession.cwd &&
        remoteAdoptedSession === remoteSession.externalSessionId && remoteTarget.session?.providerId === remoteSession.providerId &&
        (remoteTarget.session?.agentProfileId ?? '') === (remoteSession.agentProfileId ?? '')) {
        openRemoteLocation(connectionId, remoteSession.cwd)
      }
    }),
    onRemovedRemoteProject: useEventCallback((connectionId: string, remoteCwd: string) => {
      if (view === 'remote' && remoteTarget?.connectionId === connectionId &&
        (remoteTarget.cwd === remoteCwd || remoteTarget.session?.projectCwd === remoteCwd)) {
        changeView('chat')
      }
    }),
    onPick: useEventCallback(pickSession),
    onTogglePin: useEventCallback(togglePinSession),
    onArchive: useEventCallback(archiveSession),
    onRenameSession: useEventCallback(renameSession),
    onTogglePinConversation: useEventCallback(togglePinConversation),
    onArchiveConversation: useEventCallback(archiveConversation),
    onRenameConversation: useEventCallback(renameConversation),
    onNewProjectChat: useEventCallback(newConversationInProject),
    onOpenProjectChat: useEventCallback(openProjectChat),
    onPickConversation: useEventCallback(pickConversation),
    onToggleProjectPin: useEventCallback(toggleProjectPin),
    onRenameProject: useEventCallback(renameProject),
    onRemoveProject: useEventCallback(removeProject),
    onRevealProject: useEventCallback((project: ProjectMeta) => window.scry.revealProject(project.cwd)),
    onUndoArchive: useEventCallback(undoArchive),
    analyticsActive: view === 'analytics',
    quotaActive: view === 'quota',
    machinesActive: view === 'machines',
    metaPromptsActive: view === 'meta-prompts',
    fleetActive: view === 'fleet',
    onAnalytics: useEventCallback(() => changeView('analytics')),
    onQuota: useEventCallback(() => changeView('quota')),
    onMachines: useEventCallback(() => changeView('machines')),
    onSkills: useEventCallback(openSkills),
    onMcp: useEventCallback(openMcp),
    onMetaPrompts: useEventCallback(openMetaPrompts),
    onFleet: useEventCallback(() => changeView('fleet')),
    onOpenFleetSession: useEventCallback((sessionKey: string, machineId: string | null) => {
      requestFleetEntry('sessions')
      void openFleetSession(sessionKey, machineId)
      changeView('fleet')
    }),
    onOpenAllFleetSessions: useEventCallback(() => {
      requestFleetEntry('sessions')
      changeView('fleet')
    }),
    onSettings: useEventCallback(() => setSettingsTab('appearance'))
  }
  return sidebarActions
}
