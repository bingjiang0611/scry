import { describe, expect, it } from 'vitest'
import type { BackgroundWork } from '@shared/background-work'
import {
  conversationRunPresentation,
  isTerminalRunState,
  sessionRunPresentation,
  settleRunStep,
  type RunSettleInput,
  type RunSettleMemory
} from './sidebar-run-state'

const backgroundWork = (overrides: Partial<BackgroundWork>): BackgroundWork => ({
  providerId: 'pi',
  phase: 'working',
  quiet: false,
  lastEventAt: 1,
  tasks: [],
  coverage: 'partial',
  taskStop: 'unavailable',
  ...overrides
})

const settleInput = (overrides: Partial<RunSettleInput> = {}): RunSettleInput => ({
  running: false,
  completed: false,
  terminal: false,
  paused: false,
  runKey: 'run-1',
  ...overrides
})

const idleMemory: RunSettleMemory = { phase: 'idle', observedRunning: false, observedKey: undefined }

function observeRunning(key = 'run-1'): RunSettleMemory {
  return settleRunStep(idleMemory, settleInput({ running: true, runKey: key }))
}

describe('sidebar run presentation', () => {
  it('shows a live run only while it is actually advancing', () => {
    expect(sessionRunPresentation({ running: true, waitingForAnswer: false }))
      .toEqual({ live: true, state: 'running', label: '正在运行', motion: true })
    expect(conversationRunPresentation({ activeRun: true, waitingForAnswer: false }))
      .toEqual({ live: true, state: 'running', label: '运行中', motion: true })
  })

  it('keeps a question compact and still instead of giving it a run surface', () => {
    expect(sessionRunPresentation({ running: true, waitingForAnswer: true }))
      .toEqual({ live: false, state: 'waiting' })
    expect(conversationRunPresentation({ activeRun: true, waitingForAnswer: true }))
      .toEqual({ live: false, state: 'waiting' })
  })

  it('shows background waiting and quiet as two still lines, never moving particles', () => {
    const waiting = sessionRunPresentation({
      running: true,
      waitingForAnswer: false,
      backgroundWork: backgroundWork({ phase: 'waiting' })
    })
    expect(waiting).toMatchObject({ live: true, state: 'waiting', label: '等待子 Agent', hint: '新消息将排队等待' })
    expect(waiting.motion).not.toBe(true)

    const quiet = sessionRunPresentation({
      running: true,
      waitingForAnswer: false,
      backgroundWork: backgroundWork({ quiet: true })
    })
    expect(quiet).toMatchObject({ live: true, state: 'waiting', label: '后台状态待确认' })
    expect(quiet.motion).not.toBe(true)
  })

  it('keeps background progress on the real projection', () => {
    expect(sessionRunPresentation({
      running: true,
      waitingForAnswer: false,
      backgroundWork: backgroundWork({ phase: 'working' })
    })).toEqual({ live: true, state: 'running', label: '运行中', hint: '新消息将排队等待', motion: true })
  })

  it('expands an unread explicit completion but never turns unread alone into success', () => {
    expect(conversationRunPresentation({
      activeRun: false,
      waitingForAnswer: false,
      lastRunOutcome: 'completed',
      unread: true
    })).toEqual({ live: true, state: 'completed', label: '已完成' })
    expect(conversationRunPresentation({
      activeRun: false,
      waitingForAnswer: false,
      lastRunOutcome: 'completed'
    })).toEqual({ live: false, state: 'completed' })
    expect(conversationRunPresentation({ activeRun: false, waitingForAnswer: false, unread: true }))
      .toEqual({ live: false })
  })

  it('names terminal non-success without turning stopped work into success', () => {
    const labels = { failed: '运行失败', cancelled: '已取消', interrupted: '已中断' } as const
    for (const outcome of ['failed', 'cancelled', 'interrupted'] as const) {
      expect(sessionRunPresentation({ running: false, waitingForAnswer: false, lastRunOutcome: outcome }))
        .toEqual({ live: false, state: outcome, outcome: labels[outcome] })
      expect(conversationRunPresentation({ activeRun: false, waitingForAnswer: false, lastRunOutcome: outcome }))
        .toEqual({ live: false, state: outcome, outcome: labels[outcome] })
    }
    expect(isTerminalRunState('completed')).toBe(false)
    expect(isTerminalRunState(undefined)).toBe(false)
  })

  it('keeps a settled conversation live while its background command still runs', () => {
    const work = backgroundWork({ phase: 'waiting', tasks: [{
      taskId: 'job1', toolUseId: 'call-1', tool: 'Bash', description: 'job1',
      observedAt: 1, kind: 'command', state: 'running'
    }] })
    expect(conversationRunPresentation({
      activeRun: false,
      waitingForAnswer: false,
      backgroundWork: work,
      lastRunOutcome: 'completed'
    })).toEqual({
      live: true, state: 'waiting', label: '后台命令运行中',
      hint: '可以继续聊天，命令结束后会更新任务状态'
    })
  })

  it('never projects a green result over a durable block', () => {
    expect(conversationRunPresentation({
      activeRun: true,
      waitingForAnswer: false,
      lastRunOutcome: 'completed',
      unread: true,
      blocked: true
    })).toEqual({ live: false })
    // A live conversation with only the ordinary delivery note is still progress.
    expect(conversationRunPresentation({
      activeRun: true,
      waitingForAnswer: false,
      blocked: false
    })).toMatchObject({ live: true, state: 'running', motion: true })
  })
})

describe('run settle projection', () => {
  it('does not replay a completion the row mounted with', () => {
    expect(settleRunStep(idleMemory, settleInput({ completed: true }))).toEqual({
      phase: 'idle', observedRunning: false, observedKey: 'run-1'
    })
  })

  it('holds the shape when the run ends before its result arrives', () => {
    const awaiting = settleRunStep(observeRunning(), settleInput())
    expect(awaiting).toEqual({ phase: 'awaiting', observedRunning: true, observedKey: 'run-1' })
    expect(settleRunStep(awaiting, settleInput({ completed: true }))).toEqual({
      phase: 'settling', observedRunning: false, observedKey: 'run-1'
    })
  })

  it('settles only the turn this row watched', () => {
    const observed = observeRunning('run-a')
    expect(settleRunStep(observed, settleInput({ completed: true, runKey: 'run-b' }))).toEqual({
      phase: 'idle', observedRunning: false, observedKey: 'run-b'
    })
  })

  it('drops a success when the result changes to a failure', () => {
    const settling = settleRunStep(observeRunning(), settleInput({ completed: true }))
    expect(settleRunStep(settling, settleInput({ terminal: true }))).toEqual({
      phase: 'idle', observedRunning: false, observedKey: 'run-1'
    })
    expect(settleRunStep(settling, settleInput({ completed: false }))).toEqual({
      phase: 'idle', observedRunning: false, observedKey: 'run-1'
    })
  })

  it('clears a success when the same row runs again', () => {
    const settling = settleRunStep(observeRunning(), settleInput({ completed: true }))
    expect(settleRunStep(settling, settleInput({ running: true, runKey: 'run-2' }))).toEqual({
      phase: 'idle', observedRunning: true, observedKey: 'run-2'
    })
  })

  it('never holds or plays while the run is waiting or blocked', () => {
    const paused = settleRunStep(observeRunning(), settleInput({ paused: true }))
    expect(paused.phase).toBe('idle')
    expect(paused.observedRunning).toBe(false)
    expect(settleRunStep(paused, settleInput({ completed: true }))).toEqual({
      phase: 'idle', observedRunning: false, observedKey: 'run-1'
    })
  })
})
