import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { isManagedWorktreePath } from '../main/project-store'
import type { AuthenticatedRemoteRoute } from '../main/remote/authenticated-remote-route'
import { isUnboundChatPath } from '../main/unbound-chat'
import { visibleConversationTurns, type Conversation } from '../shared/conversation'
import {
  isProjectChatHistoryQuery, isProjectChatQuery, type ProjectChatSnapshot, type ProjectChatTarget
} from '../shared/project-chat'
import type { DaemonLocalEndpointDeps } from './local-ops/deps'
import { messagingEnabled } from './message-approval'
import { readProjectChatHistory } from './project-chat-history'
import { projectChatTasks } from './project-chat-tasks'

type Dependencies = Pick<DaemonLocalEndpointDeps, 'catalog' | 'workspace' | 'userDataDir'> & {
  sink: EventSink
  authorize(peer: string): boolean
}

function invalid(): never {
  throw new Error('invalid_project_chat_target')
}

function ensureRoot({ workspace, userDataDir }: Dependencies, cwd: string) {
  if (isUnboundChatPath(userDataDir, cwd) || isManagedWorktreePath(userDataDir, cwd) ||
      workspace.isPreparedWorktree(cwd) || workspace.projectStore().load().some(row => row.cwd === cwd && row.removedAt)) invalid()
  try {
    if (workspace.resolveKnownProjectDirectory(cwd) !== cwd) invalid()
  } catch {
    invalid()
  }
}

function lastTarget(root: Conversation) {
  const last = visibleConversationTurns(root).at(-1)
  const binding = last && root.bindings.find(item => item.id === last.bindingId)
  return binding ? {
    providerId: binding.providerId,
    ...(binding.agentProfileId ? { agentProfileId: binding.agentProfileId } : {})
  } : {}
}

export function createProjectChat(deps: Dependencies) {
  const { catalog, sink, authorize } = deps

  // The canonical conversation file and the host's live projection must agree. A project
  // selection never grants access to another conversation merely because its cwd matches.
  function session(cwd: string, id: string, row: Conversation | null) {
    const current = sink.getSession(id)
    if (!row || row.id !== id || row.cwd !== cwd || row.deletion || row.archivedAt ||
        !current || current.conversationId !== id || current.cwd !== cwd || current.archivedAt !== null) invalid()
    return current
  }

  async function resolve(cwd: string, { rootId, conversationId }: ProjectChatTarget) {
    const store = catalog.conversationStore()
    const [root, child] = await Promise.all([
      store.read(rootId), conversationId === rootId ? null : store.read(conversationId)
    ])
    ensureRoot(deps, cwd)
    const main = session(cwd, rootId, root)
    if (!root?.projectMain || main.parentSessionKey || main.lineage) invalid()
    if (conversationId !== rootId) {
      const member = session(cwd, conversationId, child)
      const origin = child?.delegation
      if (!origin || origin.parentSessionKey !== rootId || member.parentSessionKey !== rootId ||
          member.lineage?.kind !== 'delegated' || member.lineage.source.sessionKey !== rootId ||
          member.lineage.taskId !== origin.taskId || member.lineage.source.runId !== origin.parentRunId) invalid()
      const run = sink.getRun(origin.taskId)
      if (!run || run.origin !== 'agent' || run.sessionKey !== conversationId || run.parentRunId !== origin.parentRunId ||
          run.cwd !== cwd || !run.grantId) invalid()
    }
    return { root, main }
  }

  const assertTarget = async (cwd: string, target: ProjectChatTarget): Promise<void> => {
    await resolve(cwd, target)
  }

  const open = async (value: unknown): Promise<ProjectChatSnapshot> => {
    if (!isProjectChatQuery(value)) throw new Error('invalid_request')
    const { cwd } = value
    ensureRoot(deps, cwd)
    const rootId = value.rootId ?? (await catalog.conversationService().openProjectMain(cwd)).id
    const owners = await catalog.conversationStore().loadOwnership()
    const { root, main } = await resolve(cwd, { rootId, conversationId: rootId })
    const progress = projectChatTasks(sink, rootId, cwd)
    for (const task of progress.tasks) {
      if (!task.conversationId) continue
      const child = owners.get(task.conversationId)
      const origin = child?.delegation
      if (child && child.cwd === cwd && !child.deletion && !child.archivedAt &&
          origin?.parentSessionKey === rootId && origin.parentRunId === task.parentRunId && origin.taskId === task.taskId) {
        task.historyRevision = child.revision
      } else {
        delete task.conversationId
        delete task.activeRunId
      }
    }
    return {
      cwd, rootId, historyRevision: root.revision, ...lastTarget(root),
      ...(!messagingEnabled(sink, rootId) ? { delegationDisabled: true } : {}),
      ...(main.activeRunId ? { activeRunId: main.activeRunId } : {}),
      ...progress
    }
  }

  const route = (op: 'projectChat' | 'projectHistory'): AuthenticatedRemoteRoute => ({
    op,
    async handle(peer, request) {
      if (!authorize(peer)) return { error: 'device_not_authorized' }
      const { op: requested, ...query } = request
      if (requested !== op) return { error: 'invalid_request' }
      try {
        if (op === 'projectChat') {
          const projectChat = await open(query)
          return authorize(peer) ? { projectChat } : { error: 'device_not_authorized' }
        }
        if (!isProjectChatHistoryQuery(query)) return { error: 'invalid_request' }
        await assertTarget(query.cwd, query)
        const page = await readProjectChatHistory(catalog.conversationService(), query)
        await assertTarget(query.cwd, query)
        return authorize(peer) ? { page } : { error: 'device_not_authorized' }
      } catch (error) {
        const code = error instanceof Error ? error.message : ''
        if (!authorize(peer)) return { error: 'device_not_authorized' }
        return { error: code === 'invalid_request' || code === 'invalid_project_chat_target' ? code : 'project_chat_unavailable' }
      }
    }
  })

  return { open, assertTarget, routes: [route('projectChat'), route('projectHistory')] }
}
