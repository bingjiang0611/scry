import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { ConversationLedger } from '../main/conversation-store'
import type { ProviderId } from '../shared/provider'
import type { ProviderAdapter, ProviderRewindThreadRequest } from '../main/providers/types'
import { readTraceArchiveAsync } from '../main/transcript-archive-read'
import type { TraceArchiveTurn } from '../main/transcript-archive-paths'
import { discardTraceArchiveTurns } from '../main/transcript-archive-discard'
import { markConversationTurnsDiscarded } from '../main/conversation-turn-discard'
import { correctSessionHandoffCursor } from './handoff-cursor'
import { readBoundNativeSession } from '../host-runtime/orchestration/provider-session-records'
import { applyRewindDiscard, applyRewindRequest } from './checkpoint-recorder'

/**
 * G6 · 倒回对话, the Provider half.
 *
 * The App's list is not the conversation the Provider answers from. Discarding a turn here while the
 * Provider's thread keeps it is a lie the next prompt exposes: that turn would still be answered.
 * This module names the Provider-side boundary, has the Provider revert it through the durable
 * outbox, and only then records the discard everywhere a reader looks.
 *
 * The order is the safety argument:
 * 1. plan — read the conversation and the archive, name the last kept native turn and how many turns
 *    follow it;
 * 2. revert — the Provider removes them (`thread/revert` on Codex). A refusal stops here, so every
 *    reader still shows the conversation the user actually had;
 * 3. record — discarded runs and turns, the handoff cursor, then the conversation and archive marks.
 */

export type NativeRewindPlan = {
  runId: string
  sessionKey: string
  provider: string
  externalSessionId: string
  cwd: string
  /** Native id of the turn that stays; absent when the whole conversation is discarded. */
  keptNativeTurnId?: string
  discardedTurns: number
  /** Ordinal of the first discarded turn in the App's own conversation. */
  discardFromOrdinal: number
  runIds: string[]
}

export type NativeRewindOutcome =
  | { status: 'rewound'; discardedFrom: number }
  | { status: 'unsupported'; reason: string }
  | { status: 'failed'; reason: string }

/** One entry per run being rewound: the effect settles it, the request waits on it. */
export type RewindWaiters = Map<string, (outcome: NativeRewindOutcome) => void>

export interface RewindNativeDependencies {
  sink: () => EventSink | undefined
  conversations: () => ConversationLedger
  adapter: (provider: string) => ProviderAdapter | undefined
  userDataDir: string
  /** The archive of the Provider's own turns; injectable so the flow is testable without a worktree. */
  readArchive?: (input: { userDataDir: string; cwd: string; sessionId: string; providerId: ProviderId }) => Promise<{ turns: TraceArchiveTurn[] } | null | undefined>
  discardArchive?: (input: {
    userDataDir: string
    cwd: string
    sessionId: string
    providerId: ProviderId
    runIds: ReadonlySet<string>
    at: number
  }) => Promise<{ failed: number }>
  /** Wakes the outbox; a rewind is an effect, and nothing else may be running to pump it. */
  pump?: () => void
  /**
   * Whether this process runs a dispatcher that claims effects. The App's own daemon does not, so there
   * the rewind runs inline instead of waiting for a pump that never comes.
   */
  useOutbox?: () => boolean
  waiters: RewindWaiters
  waitMs?: number
  now?: () => number
  log?: (line: string) => void
}

export interface OrderedArchiveTurn extends TraceArchiveTurn {
  /** The App's own ordinal, so two lists can be compared without assuming they are the same list. */
  conversationOrdinal: number
}

/**
 * The boundary is the last turn the user keeps. Its native id is what `thread/revert` names, so a turn
 * without one cannot be a boundary and the caller reverts by count instead of guessing.
 */
export function nativeBoundaryOf(turns: readonly OrderedArchiveTurn[], discardFromOrdinal: number): {
  keptNativeTurnId?: string
  discardedTurns: number
} {
  let lastKeptIndex = -1
  for (let index = 0; index < turns.length; index += 1) {
    if (turns[index].conversationOrdinal < discardFromOrdinal) lastKeptIndex = index
  }
  const keptTurn = lastKeptIndex >= 0 ? turns[lastKeptIndex] : undefined
  // Every discarded turn counted here reached the Provider as a turn of its own: a prompt this App never
  // dispatched leaves no archive turn. A count that does not line up is refused rather than rounded.
  const discarded = turns.slice(lastKeptIndex + 1)
  return {
    ...(keptTurn ? { keptNativeTurnId: keptTurn.forkTurnId ?? keptTurn.providerTurnId } : {}),
    discardedTurns: discarded.length
  }
}

/** A plan exists only when every fact it names does; otherwise the host keeps the App-only path. */
export async function planNativeRewind(
  deps: Pick<RewindNativeDependencies, 'sink' | 'conversations' | 'userDataDir' | 'adapter' | 'readArchive'>,
  runId: string
): Promise<{ plan?: NativeRewindPlan; reason?: string }> {
  const sink = deps.sink()
  if (!sink) return { reason: 'orchestration_unavailable' }
  const run = sink.getRun(runId)
  if (!run?.sessionKey) return { reason: 'checkpoint_run_unknown' }
  const session = sink.getSession(run.sessionKey)
  const conversation = await deps.conversations().required(run.sessionKey)
  if (!conversation) return { reason: 'rewind_conversation_missing' }
  const target = conversation.turns.find((turn) => turn.runId === runId)
  if (!target) return { reason: 'rewind_target_missing' }
  // The native id lives on the binding of the turn the user chose. The session-catalog mirror is not the
  // authority here: a conversation's own row is keyed by the App, and its catalog can be empty.
  const binding = conversation.bindings.find((candidate) =>
    candidate.id === (target as { bindingId?: string }).bindingId && candidate.nativeSessionId && !candidate.retiredReason)
  // A conversation keeps every native id it ever had, and the App's ledger can still name the one the last
  // rewind replaced. `is_current = 1` is what says which thread the host resumes, so it wins over the ledger.
  const bound = readBoundNativeSession(sink.handle.db, run.sessionKey)
  const provider = bound?.provider ?? binding?.providerId ?? session?.provider ?? run.provider ?? undefined
  const externalSessionId = bound?.nativeSessionId ?? binding?.nativeSessionId ?? session?.catalog?.nativeSessionId
  if (!provider || !externalSessionId || !run.cwd) return { reason: 'rewind_no_native_conversation' }
  if (!deps.adapter(provider)?.rewindThread) return { reason: 'rewind_unsupported' }
  const readArchive = deps.readArchive ?? readTraceArchiveAsync
  const archive = await readArchive({
    userDataDir: deps.userDataDir,
    cwd: run.cwd,
    sessionId: externalSessionId,
    providerId: provider as ProviderId
  })
  if (!archive) return { reason: 'rewind_archive_missing' }
  const ordinals = new Map(conversation.turns.map((turn) => [turn.runId, turn.ordinal]))
  const ordered: OrderedArchiveTurn[] = archive.turns.map((turn) => ({
    ...turn,
    conversationOrdinal: ordinals.get(turn.runId) ?? 0
  }))
  const boundary = nativeBoundaryOf(ordered, target.ordinal)
  return {
    plan: {
      runId,
      sessionKey: run.sessionKey,
      provider,
      externalSessionId,
      cwd: run.cwd,
      ...(boundary.keptNativeTurnId === undefined ? {} : { keptNativeTurnId: boundary.keptNativeTurnId }),
      discardedTurns: boundary.discardedTurns,
      discardFromOrdinal: target.ordinal,
      runIds: conversation.turns.filter((turn) => turn.ordinal >= target.ordinal).map((turn) => turn.runId)
    }
  }
}

export function nativeRewindRequest(plan: NativeRewindPlan): ProviderRewindThreadRequest {
  return {
    externalSessionId: plan.externalSessionId,
    cwd: plan.cwd,
    ...(plan.keptNativeTurnId === undefined ? {} : { keptNativeTurnId: plan.keptNativeTurnId }),
    discardedTurns: plan.discardedTurns
  }
}

/**
 * Requests a native rewind: records the request and its effect, wakes the outbox, and waits for the
 * effect's own answer. A timeout is reported as unknown, never as success or failure: the effect may
 * still land, and retrying a rewind that already applied is not the user's to guess.
 */
export async function requestNativeRewind(deps: RewindNativeDependencies, runId: string): Promise<NativeRewindOutcome> {
  const planned = await planNativeRewind(deps, runId)
  if (!planned.plan) {
    const reason = planned.reason ?? 'rewind_unavailable'
    return reason === 'rewind_unsupported'
      ? { status: 'unsupported', reason }
      : { status: 'failed', reason }
  }
  const plan = planned.plan
  const sink = deps.sink()
  if (!sink) return { status: 'failed', reason: 'orchestration_unavailable' }
  const useOutbox = deps.useOutbox?.() ?? false
  const requested = applyRewindRequest(sink, { runId, plan, inline: !useOutbox }, (deps.now ?? Date.now)())
  if (requested.status !== 'requested') return { status: 'failed', reason: requested.reason }
  // The request is recorded either way. Without a dispatcher there is nothing to claim the effect, so
  // the same call runs here.
  if (!useOutbox) return executeNativeRewind(deps, runId)
  const waitMs = deps.waitMs ?? 120_000
  const answer = new Promise<NativeRewindOutcome>((resolve) => {
    deps.waiters.set(runId, resolve)
  })
  deps.pump?.()
  const settled = await Promise.race([
    answer,
    new Promise<NativeRewindOutcome>((resolve) => {
      const timer = setTimeout(() => resolve({ status: 'failed', reason: 'rewind_outcome_unknown' }), waitMs)
      timer.unref?.()
    })
  ])
  deps.waiters.delete(runId)
  return settled
}

/** Every reader's copy of the discard: runs and turns, the cursor, the conversation and the archive. */
export async function recordRewindDiscard(
  deps: RewindNativeDependencies,
  plan: NativeRewindPlan,
  at: number
): Promise<{ applied: true } | { applied: false; reason: string }> {
  const sink = deps.sink()
  if (!sink) return { applied: false, reason: 'orchestration_unavailable' }
  const decided = applyRewindDiscard(sink, { runId: plan.runId, at })
  if (decided.status !== 'rewound') {
    // The Provider already reverted, so this is the App's half of the rewind failing. The caller reports
    // it instead of claiming a rewind the conversation does not show.
    deps.log?.(`rewind discard rejected: ${decided.reason}`)
    return { applied: false, reason: decided.reason }
  }
  const runIds = new Set(plan.runIds)
  let problem: string | undefined
  try {
    await markConversationTurnsDiscarded(deps.conversations(), { id: plan.sessionKey, runIds, at })
  } catch (error) {
    problem = `rewind_conversation_mark_failed: ${String(error)}`
    deps.log?.(problem)
  }
  try {
    const writeDiscard = deps.discardArchive ?? discardTraceArchiveTurns
    const written = await writeDiscard({
      userDataDir: deps.userDataDir,
      cwd: plan.cwd,
      sessionId: plan.externalSessionId,
      providerId: plan.provider as ProviderId,
      runIds,
      at
    })
    if (written.failed > 0) {
      problem ??= `rewind_archive_mark_failed: ${written.failed}`
      deps.log?.(`rewind archive mark failed for ${written.failed} turns`)
    }
  } catch (error) {
    problem ??= `rewind_archive_mark_failed: ${String(error)}`
    deps.log?.(problem)
  }
  correctSessionHandoffCursor(sink, plan.sessionKey, {
    discardFromOrdinal: sink.getTurnByRunId(plan.runId)?.ordinal ?? plan.discardFromOrdinal,
    provider: plan.provider,
    nativeSessionId: plan.externalSessionId,
    at
  })
  return problem === undefined ? { applied: true } : { applied: false, reason: problem }
}

/**
 * Executes one queued rewind. `recordRewindDiscard` runs only after the Provider agreed, so a refusal
 * or a transport failure leaves every reader's copy unchanged and reports why.
 */
export async function executeNativeRewind(deps: RewindNativeDependencies, runId: string): Promise<NativeRewindOutcome> {
  const at = (deps.now ?? Date.now)()
  const planned = await planNativeRewind(deps, runId)
  if (!planned.plan) return { status: 'failed', reason: planned.reason ?? 'rewind_unavailable' }
  const plan = planned.plan
  const facet = deps.adapter(plan.provider)?.rewindThread
  if (!facet) return { status: 'unsupported', reason: 'rewind_unsupported' }
  let result: Awaited<ReturnType<NonNullable<ProviderAdapter['rewindThread']>['rewind']>>
  try {
    result = await facet.rewind(nativeRewindRequest(plan))
  } catch (error) {
    return { status: 'failed', reason: String((error as Error).message ?? error) }
  }
  if (result.status === 'unsupported') return { status: 'unsupported', reason: result.reason }
  const discarded = await recordRewindDiscard(deps, plan, at)
  // The Provider forgot these turns either way; only a recorded discard lets the App say so.
  if (!discarded.applied) return { status: 'failed', reason: discarded.reason }
  return { status: 'rewound', discardedFrom: plan.discardFromOrdinal }
}

/** Publishes the effect's outcome to whoever is waiting for it. */
export function settleRewindWaiter(waiters: RewindWaiters, runId: string, outcome: NativeRewindOutcome): void {
  const waiter = waiters.get(runId)
  waiters.delete(runId)
  waiter?.(outcome)
}
