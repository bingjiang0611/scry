import type { DesktopRemoteAPI, DesktopRemoteContext, DesktopRemoteHistory } from '@shared/desktop-remote'
import type { RemoteHistoryTurnsPage } from '@shared/remote-history-turns'
import type { TraceEvent } from '@shared/trace'
import type { ProjectChatSnapshot, ProjectChatTask } from '@shared/project-chat'
import type { Turn } from './format'
import { REMOTE_PROJECT_CHAT_COPY } from './constants/remote-project-chat-copy'

// The active turn already streams over the trace channel. Older hosts lacking
// revisions publish one new object per coalesced project read while idle.
export function projectHistorySignal(owner?: ProjectChatSnapshot | ProjectChatTask) {
  return owner?.activeRunId ? undefined : owner?.historyRevision ?? owner
}

export function deferProjectRefresh(hasHistory: boolean, following: boolean, readingOlder: boolean): boolean {
  return hasHistory && (!following || readingOlder)
}

export function projectTurns(page: RemoteHistoryTurnsPage): Turn[] {
  if (page.source !== 'managed_conversation') throw new Error(REMOTE_PROJECT_CHAT_COPY.history)
  return page.turns.map(turn => {
    const runId = turn.runId
    if (!runId) throw new Error(REMOTE_PROJECT_CHAT_COPY.history)
    const items = turn.items.map((item, position): TraceEvent => {
      if (item.kind !== 'output') throw new Error(REMOTE_PROJECT_CHAT_COPY.history)
      return { id: `${runId}:${position}`, runId, ts: '', kind: 'model', stage: 'text', text: item.text }
    })
    return { runId, userText: turn.userText, items, done: true }
  })
}

export type RemoteHistoryEvidence = Pick<DesktopRemoteHistory, 'status' | 'reason' | 'before' | 'hasOlder' | 'snapshot' | 'detailCursor'> & {
  partial?: boolean
  projectPages?: { totalTurns: number; complete: boolean }
}

export async function remoteHistory(api: DesktopRemoteAPI, id: string, context: DesktopRemoteContext,
  cursor?: Pick<RemoteHistoryEvidence, 'before' | 'snapshot' | 'detailCursor' | 'projectPages'>
): Promise<RemoteHistoryEvidence & Pick<DesktopRemoteHistory, 'turns'>> {
  if (!context.projectChat) {
    if (!cursor) return api.history(id, context)
    return cursor.detailCursor
      ? api.history(id, context, undefined, undefined, cursor.detailCursor)
      : api.history(id, context, cursor.before, cursor.snapshot)
  }
  const page = await api.projectHistory(id, { cwd: context.cwd, ...context.projectChat,
    ...(cursor?.before !== undefined ? { before: cursor.before } : {}) })
  if (cursor && (cursor.snapshot !== page.snapshot || cursor.projectPages?.totalTurns !== page.totalTurns)) {
    throw new Error(REMOTE_PROJECT_CHAT_COPY.history)
  }
  const complete = (page.completeness === 'complete' || page.pageComplete === true) &&
    (!cursor || cursor.projectPages?.complete === true)
  return { turns: projectTurns(page), status: 'available', hasOlder: page.hasOlder,
    before: page.offset, snapshot: page.snapshot, projectPages: { totalTurns: page.totalTurns, complete },
    partial: page.hasOlder || !complete }
}
