import type { ProjectChatTarget, ProjectChatTask } from '@shared/project-chat'
import type { RemoteTarget } from '../app-types'
import { updateComposerDraft, type ComposerDraft } from '../composer-drafts'
import { remoteDraftKey } from '../components/RemoteChatShared'
import { appendMetaPrompt } from '../meta-prompts'

export type MetaPromptTarget = {
  view: 'chat' | 'conversation' | 'remote'
  draftKey: string | null
  generation?: number
}

// A previously mounted project can release its binding after a new selection.
export function bindRemoteProject(
  current: RemoteTarget | null,
  owner: Pick<RemoteTarget, 'generation' | 'connectionId' | 'cwd'>,
  target?: ProjectChatTarget,
  task?: ProjectChatTask
): RemoteTarget | null {
  if (!current?.projectMain || current.generation !== owner.generation ||
      current.connectionId !== owner.connectionId || current.cwd !== owner.cwd) return current
  const projectChat = target?.rootId && target.conversationId ? target : undefined
  const projectTask = target
    ? projectChat && projectChat.conversationId !== projectChat.rootId ? task : undefined
    : current.projectTask
  if (current.projectChat?.rootId === projectChat?.rootId &&
      current.projectChat?.conversationId === projectChat?.conversationId &&
      current.projectTask?.taskId === projectTask?.taskId &&
      current.projectTask?.parentRunId === projectTask?.parentRunId &&
      current.projectTask?.conversationId === projectTask?.conversationId) return current
  const { projectTask: _previous, ...rest } = current
  return { ...rest, projectChat, ...(projectTask ? { projectTask } : {}) }
}

export function remoteWorkbenchKey(remote: RemoteTarget | null, adoptedSession?: string): string | null {
  if (!remote) return null
  const { connectionId, cwd, projectMain, projectChat } = remote
  if (projectMain) return projectChat ? remoteDraftKey(connectionId, cwd, undefined, projectChat) : null
  return remoteDraftKey(connectionId, cwd, adoptedSession)
}

export function metaPromptInsertion(target: MetaPromptTarget, remote: RemoteTarget | null, key: string | null) {
  const destination = target.draftKey
  if (!destination || (target.view === 'remote' && (!remote || target.generation !== remote.generation || destination !== key))) return
  return (drafts: ReadonlyMap<string, ComposerDraft>, body: string) =>
    updateComposerDraft(drafts, destination, draft => ({ ...draft, input: appendMetaPrompt(draft.input, body) })).drafts
}
