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
    const groups = new Map<string, { sessionId: string; providerId: ProviderId; runIds: string[] }>()
    for (const turn of turns) {
      if (!turn.archive) continue
      const binding = conversation.bindings.find((candidate) => candidate.id === turn.bindingId)
      if (!binding) continue
      const key = `${binding.id}\0${turn.archive.sessionId}`
      const group = groups.get(key)
      if (group) group.runIds.push(turn.runId)
      else groups.set(key, { sessionId: turn.archive.sessionId, providerId: binding.providerId, runIds: [turn.runId] })
    }
    const loaded = new Map<string, LoadedSessionTurn>()
    await Promise.all([...groups.values()].map(async (group) => {
      const args = { cwd: conversation.cwd, sessionId: group.sessionId, userDataDir, providerId: group.providerId }
      let archiveTurns: TraceArchiveTurn[]
      try {
        archiveTurns = await readTurns(args, group.runIds)
      } catch {
        return
      }
      const context = { userDataDir }
      const binding = conversation.bindings.find((candidate) => candidate.id === turns
        .find((turn) => turn.archive?.sessionId === group.sessionId)?.bindingId)
      const status = group.providerId === 'pi' || group.providerId === 'rotom'
        ? await readPiTaskStatus({
          userDataDir, providerId: group.providerId, agentProfileId: binding?.agentProfileId,
          cwd: conversation.cwd, sessionId: group.sessionId
        })
        : null
      for (const archiveTurn of archiveTurns) {
        applyPiTaskStatusToTurns([archiveTurn], status)
        const projected = mergeSessionTurns([], {
          version: 3, cwd: conversation.cwd, sessionId: group.sessionId, providerId: group.providerId,
          turns: [archiveTurn]
        }, context)[0]
        if (projected) loaded.set(archiveTurn.runId, projected)
      }
    }))
    return loaded
  }
}
