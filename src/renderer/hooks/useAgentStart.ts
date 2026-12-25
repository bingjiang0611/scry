import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { ActiveRun, TraceEvent } from '@shared/trace'
import type { AgentQuestionRequest, AgentStartRequest, AgentStartResult } from '@shared/runtime'
import type { Turn } from '../format'
import { applyTraceBatch } from '../format'
import type { TraceBatchReceipt } from '../env'
import { startWithWorkspaceReceipt } from '../workspace-drafts'
import { workspaceCopy } from '../constants/workspace-copy'
import {
  applyStopState, beginOptimisticTurn, buildAgentStartRequest, confirmOptimisticTurn, discardOptimisticTurn,
  mergeRecoveredRun, questionDeltaRunId, rendererTraceResyncBridge, resynchronizeLiveTrace, restoredRunRuntimeState,
  replayRunLifecycleDeltas,
  type OlderSessionPage, type PendingStartEvents, type RunLifecycleDelta, type PendingQuestionDelta, type StopStateMap
} from './useAgentSession-helpers'

type Ref<T> = MutableRefObject<T>
type Setter<T> = Dispatch<SetStateAction<T>>

export function useAgentStart(deps: {
  cachedDisplayRef: Ref<boolean>
  cachedHistoryRef: Ref<{ sessionId: string; page: OlderSessionPage | null | undefined } | null>
  resyncGeneration: Ref<number>
  focusedRunIdRef: Ref<string | null>
  pendingStartRef: Ref<PendingStartEvents | null>
  discardPendingStart: () => void
  commitTraceReceipts: (receipts: TraceBatchReceipt[]) => void
  pendingStartSequenceRef: Ref<number>
  focusLifecycleDeltasRef: Ref<{ runId: string; deltas: RunLifecycleDelta[] } | null>
  focusQuestionDeltasRef: Ref<{ runId: string; deltas: PendingQuestionDelta[] } | null>
  focusTraceDeltasRef: Ref<{ runId: string; events: TraceEvent[] } | null>
  clearedRuns: Ref<Set<string>>
  prepareRunFocus: (runId: string) => void
  setRunning: Setter<boolean>
  setTurns: Setter<Turn[]>
  setPendingQuestions: Setter<AgentQuestionRequest[]>
  setStopStates: Setter<StopStateMap>
}) {
  const {
    cachedDisplayRef, cachedHistoryRef, resyncGeneration, focusedRunIdRef, pendingStartRef,
    discardPendingStart, commitTraceReceipts, pendingStartSequenceRef, focusLifecycleDeltasRef,
    focusQuestionDeltasRef, focusTraceDeltasRef, clearedRuns,
    prepareRunFocus, setRunning, setTurns, setPendingQuestions, setStopStates
  } = deps
  const send = useCallback(async (
    text: string, options: Omit<AgentStartRequest, 'prompt'> = {}
  ): Promise<AgentStartResult | null> => {
    const request = buildAgentStartRequest(text, options)
    if (!request) return null
    cachedDisplayRef.current = false
    cachedHistoryRef.current = null
    const generation = ++resyncGeneration.current
    focusedRunIdRef.current = null
    discardPendingStart()
    const pending: PendingStartEvents = { trace: [], receipts: [], lifecycle: [], questions: [] }
    pendingStartRef.current = pending
    setPendingQuestions([])
    setRunning(true)
    const pendingRunId = `pending-run-${Date.now().toString(36)}-${pendingStartSequenceRef.current++}`
    setTurns(previous => beginOptimisticTurn(previous, pendingRunId, request))
    let result: AgentStartResult
    try {
      result = await startWithWorkspaceReceipt(request)
    } catch (error) {
      if (pendingStartRef.current === pending) discardPendingStart()
      setTurns(previous => discardOptimisticTurn(previous, pendingRunId))
      if (generation === resyncGeneration.current) setRunning(false)
      throw error
    }
    // A long preparation may finish after another draft/history selection. Do not steal its focus.
    const { runId } = result
    const focused = focusedRunIdRef.current
    if (pendingStartRef.current !== pending || (focused !== null && focused !== runId)) {
      if (pendingStartRef.current === pending) discardPendingStart()
      setTurns(previous => discardOptimisticTurn(previous, pendingRunId))
      return result
    }
    pendingStartRef.current = null
    focusedRunIdRef.current = runId
    clearedRuns.current.delete(runId)
    const trace = pending.trace.filter(event => event.runId === runId)
    const lifecycle = pending.lifecycle.filter(delta => delta.event.runId === runId)
    const questions = pending.questions.filter(delta => questionDeltaRunId(delta) === runId)
    const focusTrace = focusTraceDeltasRef.current
    if (focusTrace?.runId === runId) {
      for (const event of trace) focusTrace.events.push(event)
    }
    const focusQuestions = focusQuestionDeltasRef.current
    if (focusQuestions?.runId === runId) {
      for (const delta of questions) focusQuestions.deltas.push(delta)
    }
    const actualRequest = result.workspace ? { ...request, cwd: result.workspace.cwd } : request
    setTurns(previous => {
      const confirmed = confirmOptimisticTurn(previous, pendingRunId, runId, actualRequest)
      return replayRunLifecycleDeltas(applyTraceBatch(confirmed, trace, clearedRuns.current), lifecycle)
    })
    setRunning(lifecycle.length === 0)
    setPendingQuestions(previous => restoredRunRuntimeState(
      runId, previous.filter(question => question.runId === runId), questions, lifecycle
    ).pendingQuestions)
    commitTraceReceipts(pending.receipts)
    return result
  }, [cachedDisplayRef, cachedHistoryRef, resyncGeneration, focusedRunIdRef, pendingStartRef, discardPendingStart,
    pendingStartSequenceRef, clearedRuns, setRunning, setTurns, setPendingQuestions, commitTraceReceipts,
    focusTraceDeltasRef, focusQuestionDeltasRef])

  const adoptStartedRun = useCallback(async (runId: string): Promise<
    { status: 'focused'; run: ActiveRun } | { status: 'unavailable' } | { status: 'superseded' }
  > => {
    prepareRunFocus(runId)
    const generation = resyncGeneration.current
    const stale = (candidate = runId) => generation !== resyncGeneration.current || candidate !== runId ||
      focusedRunIdRef.current !== runId || clearedRuns.current.has(runId)
    const focused = await window.scry.focusRun(runId)
    if (stale()) return { status: 'superseded' }
    if (!focused) return { status: 'unavailable' }
    let snapshot: ActiveRun | null = null
    const outcome = await resynchronizeLiveTrace(rendererTraceResyncBridge(), run => {
      snapshot = run
      setTurns(previous => mergeRecoveredRun(previous, run))
      const lifecycle = focusLifecycleDeltasRef.current?.runId === runId ? focusLifecycleDeltasRef.current.deltas : []
      const questions = focusQuestionDeltasRef.current?.runId === runId ? focusQuestionDeltasRef.current.deltas : []
      const state = restoredRunRuntimeState(run.done ? null : runId, run.pendingQuestions ?? [], questions, lifecycle)
      setRunning(state.running)
      setPendingQuestions(state.pendingQuestions)
      if (run.stopState) setStopStates(previous => applyStopState(previous, run.stopState!))
    }, stale)
    if (stale()) return { status: 'superseded' }
    if (!outcome.aligned) throw new Error(workspaceCopy.boundFailed)
    return snapshot ? { status: 'focused', run: snapshot } : { status: 'unavailable' }
  }, [prepareRunFocus, resyncGeneration, focusedRunIdRef, clearedRuns, focusLifecycleDeltasRef,
    focusQuestionDeltasRef, setTurns, setRunning, setPendingQuestions, setStopStates])

  return { send, adoptStartedRun }
}
