import { expect, it, vi } from 'vitest'
import { inspectObservedBackgroundTask, stopObservedBackgroundTask } from './background-task-control'
import type { TraceEvent } from '../shared/trace'

it('authorizes only a live Qoder run and its observed, stoppable task', async () => {
  const stopBackgroundTask = vi.fn().mockResolvedValue({ status: 'requested', message: 'requested' })
  const work = {
    providerId: 'qoder', phase: 'waiting', coverage: 'partial', taskStop: 'available', quiet: false, lastEventAt: 0,
    tasks: [{ taskId: 'task-1', toolUseId: 'call', tool: 'Bash', description: 'write', observedAt: 0 }]
  } as const
  const state = { done: false, providerId: 'qoder', items: [{ backgroundWork: { ...work, tasks: [...work.tasks] } }] as TraceEvent[] }
  const lookup = (runId: string) => runId === 'run-1' ? { state, control: { stopBackgroundTask } } : undefined
  for (const payload of [null, {}, { runId: 1, taskId: 'task-1' }, { runId: 'wrong-run', taskId: 'task-1' }, { runId: 'run-1', taskId: 'other-task' }, { runId: 'run-1', taskId: 'x'.repeat(257) }]) {
    expect(await stopObservedBackgroundTask(payload, lookup)).toMatchObject({ status: 'rejected' })
  }
  state.done = true
  expect(await stopObservedBackgroundTask({ runId: 'run-1', taskId: 'task-1' }, lookup)).toMatchObject({ status: 'unavailable' })
  state.done = false
  state.providerId = 'claude'
  expect(await stopObservedBackgroundTask({ runId: 'run-1', taskId: 'task-1' }, lookup)).toMatchObject({ status: 'rejected' })
  expect(stopBackgroundTask).not.toHaveBeenCalled()
  state.providerId = 'pi'
  expect(await stopObservedBackgroundTask({ runId: 'run-1', taskId: 'task-1' }, lookup)).toMatchObject({ status: 'requested' })
  expect(stopBackgroundTask).toHaveBeenCalledExactlyOnceWith('task-1')
  const noCapability = { ...work, tasks: [{ ...work.tasks[0], canStop: false }] }
  const piState = { done: false, providerId: 'pi', items: [{ backgroundWork: noCapability }] as TraceEvent[] }
  expect(await stopObservedBackgroundTask({ runId: 'run-1', taskId: 'task-1' }, (id) => id === 'run-1' ? { state: piState, control: { stopBackgroundTask } } : undefined))
    .toMatchObject({ status: 'unavailable' })
})

it('reads bounded detail only for an observed task with inspect capability', async () => {
  const inspectBackgroundTask = vi.fn().mockResolvedValue({ status: 'ok', text: 'line', truncated: false })
  const work = {
    providerId: 'pi', phase: 'waiting', coverage: 'partial', taskStop: 'unavailable', quiet: false, lastEventAt: 0,
    tasks: [{ taskId: 'task-1', toolUseId: 'call', tool: 'Agent', description: 'worker', observedAt: 0, canInspect: true }]
  } as const
  const lookup = (runId: string) => runId === 'run-1'
    ? { state: { done: false, providerId: 'pi', items: [{ backgroundWork: work }] as unknown as TraceEvent[] }, control: { inspectBackgroundTask } }
    : undefined
  expect(await inspectObservedBackgroundTask({ runId: 'run-1', taskId: 'task-1', lines: 999 }, lookup))
    .toEqual({ status: 'ok', text: 'line', truncated: false })
  expect(inspectBackgroundTask).toHaveBeenCalledWith('task-1', { lines: 200 })
  expect(await inspectObservedBackgroundTask({ runId: 'run-1', taskId: 'other' }, lookup)).toMatchObject({ status: 'rejected' })
  const noCapability = { ...work, tasks: [{ ...work.tasks[0], canInspect: false }] }
  expect(await inspectObservedBackgroundTask({ runId: 'run-1', taskId: 'task-1' }, (id) => id === 'run-1'
    ? { state: { done: false, providerId: 'pi', items: [{ backgroundWork: noCapability }] as unknown as TraceEvent[] }, control: { inspectBackgroundTask } }
    : undefined)).toMatchObject({ status: 'unavailable' })
  expect(inspectBackgroundTask).toHaveBeenCalledTimes(1)
})
