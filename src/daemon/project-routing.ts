import { sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { readBoundNativeSession } from '../host-runtime/orchestration/provider-session-records'
import { isProjectFollowup } from '../host-runtime/orchestration/run-metadata'
import { isPeerActor, LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import { permissionEffectWithinCaller } from '../shared/permission-policy'
import type { ProjectChatTask } from '../shared/project-chat'
import { messagingEnabled } from './message-approval'

export function coordinatingRun(sink: EventSink, rootId: string, cwd: string, runId: string) {
  const root = sink.getSession(rootId)
  if (!root || root.conversationId !== rootId || root.cwd !== cwd || root.parentSessionKey || root.lineage ||
      root.archivedAt !== null || root.activeRunId !== runId || !messagingEnabled(sink, rootId)) return
  const run = sink.getRun(runId)
  if (run?.sessionKey === rootId && run.cwd === cwd && run.lifecycle === 'dispatched' && !run.stopState &&
      !run.parentRunId && !run.grantId && (run.origin === 'local' || run.origin === 'remote') &&
      (run.ownerActor === LOCAL_USER_ACTOR || isPeerActor(run.ownerActor))) return run
}

// Rank only the public labels already visible in this project. A word match
// helps the coordinator find a thread, but never authorizes or launches work.
function terms(text: string): Set<string> {
  const words = new Set<string>()
  for (const [word] of text.toLowerCase().matchAll(/\p{Script=Han}+|[\p{L}\p{N}_-]+/gu)) {
    if (/^\p{Script=Han}/u.test(word)) {
      const chars = Array.from(word)
      for (let i = 1; i < chars.length; i++) words.add(chars[i - 1] + chars[i])
    } else if (word.length > 1) words.add(word)
  }
  return words
}

export function coordinatorTasks(tasks: ProjectChatTask[], prompt: string, limit: number): ProjectChatTask[] {
  const query = terms(prompt.slice(0, 4096))
  const scored = tasks.map(task => {
    const matches = Array.from(terms(task.title)).filter(term => query.has(term)).length
    return { task, matches }
  })
  return scored.sort((a, b) => Number(b.task.status === 'blocked') - Number(a.task.status === 'blocked') ||
    b.matches - a.matches).slice(0, limit).map(row => row.task)
}

// A hint lasts for one caller turn and one version of the child. It contains
// neither a session key nor an old task id. Recompute it at admission.
export function projectThreadHint(sink: EventSink, rootId: string, cwd: string, runId: string, task: ProjectChatTask) {
  const key = task.conversationId
  if (!key || task.status !== 'completed' || task.activeRunId) return
  const child = sink.getSession(key)
  const latest = child?.lastRunId && sink.getRun(child.lastRunId)
  const first = sink.getRun(task.taskId)
  const parent = sink.getRun(runId)
  if (!child || child.archivedAt !== null || child.activeRunId || child.parentSessionKey !== rootId ||
      !first?.grantId || !latest || latest.lifecycle !== 'settled' || latest.sessionKey !== key ||
      latest.cwd !== cwd || latest.grantId !== first.grantId || latest.origin !== 'agent' ||
      (latest.runId !== task.taskId && !isProjectFollowup(latest.intentCommandId)) ||
      !latest.parentRunId || sink.getRun(latest.parentRunId)?.sessionKey !== rootId ||
      child.provider !== first.provider || child.profile !== first.profile ||
      !latest.permissionMode || !parent?.permissionMode ||
      !permissionEffectWithinCaller(parent.provider, parent.permissionMode, child.provider, latest.permissionMode) ||
      !messagingEnabled(sink, key)) return
  const view = sink.readView()
  const grant = view.getGrant?.(first.grantId)
  if (!grant || grant.revokedAt !== null || grant.callerSessionKey !== rootId || grant.targetSessionKey !== key ||
      view.listQueuedRuns?.(key).length) return
  // A claimed result can still say completed after the user takes over.
  if (sink.handle.db.prepare(`SELECT 1 FROM orch_p_run WHERE session_key=? AND intent_seq>?
    AND origin IN ('local','remote') LIMIT 1`).get(key, first.intentSeq)) return
  const binding = readBoundNativeSession(sink.handle.db, key)
  if (!binding || binding.provider !== child.provider || binding.profile !== (child.profile ?? '') || binding.cwd !== cwd) return
  const token = sha256Hex(JSON.stringify([rootId, runId, key, latest.runId, latest.intentSeq, binding.nativeSessionId])).slice(0, 32)
  return { token, key, grantId: first.grantId, resume: binding.nativeSessionId, previous: latest }
}
