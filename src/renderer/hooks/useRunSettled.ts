import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  RUN_SETTLE_MS,
  isTerminalRunState,
  settleRunStep,
  type RunKey,
  type RunSettleMemory,
  type RunSettlePhase,
  type SidebarRunPresentation
} from '../sidebar-run-state'
import { SIDEBAR_RUN_COPY } from '../constants/sidebar-copy'

// Keep the shape change in the same commit as the catalog update so a split
// running/result update cannot paint a one-frame collapse.
const useCommitEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect

export interface RunRowState {
  phase: RunSettlePhase
  /** The row earns a second line: a run in flight, a just-finished run, or an unread result. */
  live: boolean
  /** The label for that second line, including the hold after a watched run ends. */
  label?: string
  /** A watched run completed and the completion check may show. */
  done: boolean
}

function settledLabel(
  presentation: SidebarRunPresentation,
  phase: RunSettlePhase,
  live: boolean
): string | undefined {
  if (presentation.label) return presentation.label
  if (presentation.state === 'completed' && live) return SIDEBAR_RUN_COPY.completed
  if (phase === 'awaiting') return SIDEBAR_RUN_COPY.finishing
  return undefined
}

/**
 * Projects a presentation into the row's live second line, holding its shape across a run
 * ending and its result arriving in separate catalog updates. The timeout ends the visual
 * hold; it never decides that a run succeeded.
 */
export function useRunSettled({
  presentation,
  runKey,
  blocked = false
}: {
  presentation: SidebarRunPresentation
  runKey?: RunKey
  /** A durable wait or block: the row must stay still and must not hold a run shape. */
  blocked?: boolean
}): RunRowState {
  const memory = useRef<RunSettleMemory>({
    phase: 'idle',
    observedRunning: presentation.motion === true,
    observedKey: runKey
  })
  const [phase, setPhase] = useState<RunSettlePhase>('idle')
  const running = presentation.motion === true
  const completed = presentation.state === 'completed'
  const terminal = isTerminalRunState(presentation.state)
  const paused = blocked || presentation.state === 'waiting'

  useCommitEffect(() => {
    const previous = memory.current
    const next = settleRunStep(previous, { running, completed, terminal, paused, runKey })
    memory.current = next
    // History rows keep their mount state; only a real phase change schedules a render.
    if (next.phase !== previous.phase) setPhase(next.phase)
  }, [running, completed, terminal, paused, runKey])

  useEffect(() => {
    if (phase === 'idle') return
    const timer = setTimeout(() => {
      memory.current = { phase: 'idle', observedRunning: false, observedKey: undefined }
      setPhase('idle')
    }, RUN_SETTLE_MS)
    return () => clearTimeout(timer)
  }, [phase])

  const live = presentation.live || phase !== 'idle'
  return {
    phase,
    live,
    label: settledLabel(presentation, phase, live),
    done: live && completed
  }
}
