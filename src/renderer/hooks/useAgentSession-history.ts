import type { ActiveRun, TraceEvent } from '@shared/trace'
import type { ParsedTurn } from '../env'
import type { Turn } from '../format'
import { applyTraceBatch } from '../trace-batch'
import {
  mergeActiveRun,
  replayRunLifecycleDeltas,
  sessionTurnsWithActiveRun,
  type OlderSessionPage,
  type RunLifecycleDelta
} from './useAgentSession-helpers'

export function restoreSessionTurns(
  previous: Turn[],
  sessionId: string,
  parsed: ParsedTurn[],
  activeRun: ActiveRun | null,
  page: OlderSessionPage | null | undefined,
  traceDeltas: TraceEvent[],
  lifecycleDeltas: RunLifecycleDelta[],
  clearedRuns: Set<string>,
  followedRunId: string | null = null
): Turn[] {
  const snapshot = sessionTurnsWithActiveRun(sessionId, parsed, activeRun, page?.offset ?? 0)
  if (!activeRun) return keepFollowedRun(previous, snapshot, followedRunId, clearedRuns)
  if (page?.projection) {
    const items = new Map(activeRun.items.map((item) => [item.id, item]))
    const fresh = traceDeltas.filter((item) => {
      const previous = items.get(item.id)
      return !previous || item.stage === 'result_superseded' || Date.parse(item.ts) > Date.parse(previous.ts)
    })
    return replayRunLifecycleDeltas(applyTraceBatch(snapshot, fresh, clearedRuns), lifecycleDeltas)
  }
  const local = previous.find((turn) => turn.runId === activeRun.runId)
  const merged = local ? mergeActiveRun([local], activeRun)[0] : activeRun
  return replayRunLifecycleDeltas(
    snapshot.map((turn) => (turn.runId === activeRun.runId ? merged : turn)),
    lifecycleDeltas
  )
}

// A history page is read before its active-run check, so a run that ends in between is in
// neither: not yet archived, no longer active. The renderer already holds that run's live turn;
// dropping it would leave only the trace that arrives afterwards, a turn with no prompt or reply.
// Keep the followed run's local turn until a page carries it. A last page turn with the same
// prompt may be that run archived under a provider id, so it is not duplicated.
function keepFollowedRun(previous: Turn[], snapshot: Turn[], followedRunId: string | null, clearedRuns: Set<string>): Turn[] {
  if (!followedRunId || clearedRuns.has(followedRunId) || snapshot.some((turn) => turn.runId === followedRunId)) return snapshot
  const local = previous.find((turn) => turn.runId === followedRunId)
  if (!local || snapshot.at(-1)?.userText === local.userText) return snapshot
  return [...snapshot, local]
}

export async function readTerminalEvidence(turn: Turn): Promise<TraceEvent[]> {
  const { providerId, cwd, externalSessionId } = turn
  if (!providerId || !cwd || !externalSessionId || !window.scry.turnTerminalEvidence) return []
  return window.scry.turnTerminalEvidence({
    providerId, agentProfileId: turn.agentProfileId, cwd, externalSessionId
  }, turn.runId)
}
