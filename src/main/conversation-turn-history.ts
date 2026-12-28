import type { ProviderId } from '../shared/provider'
import type { Conversation } from '../shared/conversation'
import type { LoadedSessionTurn } from '../shared/session-history'
import { mergeSessionTurns } from './session-history'
import { readTraceArchiveTurnsAsync, type TraceArchiveTurn } from './transcript-archive'
import { applyPiTaskStatusToTurns, readPiTaskStatus } from './pi-task-status-store'

type ConversationTurn = Conversation['turns'][number]

export function createConversationTurnLoader({
  userDataDir, readTurns = readTraceArchiveTurnsAsync
}: {
  userDataDir: string
  readTurns?: (args: { cwd: string; sessionId: string; userDataDir: string; providerId: ProviderId },
    runIds: readonly string[]) => Promise<TraceArchiveTurn[]>
}): (conversation: Conversation, turns: readonly ConversationTurn[]) => Promise<Map<string, LoadedSessionTurn>> {
  return async (conversation, turns) => {
    const groups = new Map<string, { sessionId: string; binding: Conversation['bindings'][number]; runIds: string[] }>()
    for (const turn of turns) {
      if (!turn.archive) continue
      const binding = conversation.bindings.find((candidate) => candidate.id === turn.bindingId)
      if (!binding) continue
      const key = `${binding.id}\0${turn.archive.sessionId}`
      const group = groups.get(key)
      if (group) group.runIds.push(turn.runId)
      else groups.set(key, { sessionId: turn.archive.sessionId, binding, runIds: [turn.runId] })
    }
    const loaded = new Map<string, LoadedSessionTurn>()
    await Promise.all([...groups.values()].map(async (group) => {
      const { providerId, agentProfileId } = group.binding
      const args = { cwd: conversation.cwd, sessionId: group.sessionId, userDataDir, providerId }
      let archiveTurns: TraceArchiveTurn[]
      try {
        archiveTurns = await readTurns(args, group.runIds)
      } catch {
        return
      }
      const context = { userDataDir }
      const status = providerId === 'pi' || providerId === 'rotom'
        ? await readPiTaskStatus({ ...args, agentProfileId })
        : null
      for (const archiveTurn of archiveTurns) {
        applyPiTaskStatusToTurns([archiveTurn], status)
        const projected = mergeSessionTurns([], {
          version: 3, cwd: conversation.cwd, sessionId: group.sessionId, providerId,
          turns: [archiveTurn]
        }, context)[0]
        if (projected) loaded.set(archiveTurn.runId, projected)
      }
    }))
    return loaded
  }
}
