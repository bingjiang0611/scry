import { describe, expect, it } from 'vitest'
import { backgroundWorkByRun, backgroundWorkForRun, conversationBackgroundWork, isActiveBackgroundTask, type BackgroundTask, type BackgroundWork } from './background-work'

const task = (overrides: Partial<BackgroundTask>): BackgroundTask => ({
  taskId: 'task', toolUseId: 'call', tool: 'Agent', description: 'worker', observedAt: 0,
  canStop: false, ...overrides
})
const work = (overrides: Partial<BackgroundWork> = {}): BackgroundWork => ({
  providerId: 'pi', phase: 'waiting', quiet: false, lastEventAt: 0,
  tasks: [task({ taskId: 'a', originRunId: 'run-a', canStop: true }), task({ taskId: 'b', originRunId: 'run-b' })],
  coverage: 'partial', taskStop: 'available', ...overrides
})

describe('background work attribution', () => {
  it('projects only tasks that the run launched and recomputes the stop control', () => {
    expect(backgroundWorkForRun(work(), 'run-a').tasks.map((row) => row.taskId)).toEqual(['a'])
    expect(backgroundWorkForRun(work(), 'run-a').taskStop).toBe('available')
    expect(backgroundWorkForRun(work(), 'run-b').tasks.map((row) => row.taskId)).toEqual(['b'])
    expect(backgroundWorkForRun(work(), 'run-b').taskStop).toBe('unavailable')
    expect(backgroundWorkForRun(work(), 'unrelated')).toMatchObject({ tasks: [], taskStop: 'unavailable' })
  })

  it('projects late work separately for every originating run', () => {
    expect(backgroundWorkByRun(work()).map(({ runId, work: projected }) => [runId, projected.tasks.map((row) => row.taskId)]))
      .toEqual([['run-a', ['a']], ['run-b', ['b']]])
  })

  it('does not describe a filtered list as a complete snapshot of the session', () => {
    const full = work({ complete: true })
    const filtered = backgroundWorkForRun(full, 'run-b')
    expect(filtered.complete).toBe(false)
    expect(backgroundWorkForRun(filtered, 'run-b').complete).toBe(false)
    expect(backgroundWorkForRun(full, 'unrelated')).toMatchObject({ complete: false, tasks: [] })
    expect(backgroundWorkForRun(work({ complete: true, tasks: [] }), 'unrelated')).toMatchObject({ complete: true, tasks: [] })
    expect(full.tasks).toHaveLength(2)
    expect(full.complete).toBe(true)
  })

  it('keeps an unattributed Pi task off every run card instead of broadcasting it', () => {
    const unattributed = work({ tasks: [task({ taskId: 'legacy' })] })
    expect(backgroundWorkForRun(unattributed, 'run-a').tasks).toEqual([])
  })

  it('does not change the session-wide projection for providers without run attribution', () => {
    const qoder = work({ providerId: 'qoder' })
    expect(backgroundWorkForRun(qoder, 'run-a').tasks.map((row) => row.taskId)).toEqual(['a', 'b'])
  })

  it('derives phase from the projected run instead of keeping a foreign session phase', () => {
    const mixed = work({
      phase: 'waiting',
      tasks: [
        task({ taskId: 'a', originRunId: 'run-a', state: 'running' }),
        task({ taskId: 'b', originRunId: 'run-b', state: 'complete' })
      ]
    })
    expect(backgroundWorkForRun(mixed, 'run-a')).toMatchObject({ phase: 'waiting', tasks: [{ taskId: 'a' }] })
    expect(backgroundWorkForRun(mixed, 'run-b')).toMatchObject({ phase: 'inactive', tasks: [{ taskId: 'b' }] })
  })

  it('follows live work owned by an earlier turn of the same conversation', () => {
    const running = work({
      phase: 'waiting', conversationId: 'conv-1',
      tasks: [task({ taskId: 'old', originRunId: 'run-1', state: 'running', kind: 'command', tool: 'Bash' })]
    })
    const finished = work({
      phase: 'inactive', conversationId: 'conv-1',
      tasks: [task({ taskId: 'new', originRunId: 'run-2', state: 'complete' })]
    })
    const merged = conversationBackgroundWork({ 'run-1': running, 'run-2': finished }, 'conv-1', 'run-2')
    expect(merged).toMatchObject({ phase: 'waiting', tasks: [{ taskId: 'old' }], conversationId: 'conv-1' })
    expect(conversationBackgroundWork({ 'run-1': running, 'run-2': finished }, 'conv-1')).toBeDefined()
  })

  it('keeps lost tasks inactive without relabeling legacy unconfirmed rows', () => {
    const lost = work({
      tasks: [task({ taskId: 'lost-task', originRunId: 'run-a', state: 'lost' })],
      taskStop: 'available'
    })
    expect(isActiveBackgroundTask(lost.tasks[0]!)).toBe(false)
    expect(backgroundWorkForRun(lost, 'run-a')).toMatchObject({ phase: 'inactive', taskStop: 'unavailable' })
    const legacy = task({ taskId: 'legacy', originRunId: 'run-a', state: 'running', status: 'unconfirmed' })
    expect(isActiveBackgroundTask(legacy)).toBe(false)
    expect(backgroundWorkForRun(work({ tasks: [legacy], taskStop: 'available' }), 'run-a'))
      .toMatchObject({ phase: 'inactive', taskStop: 'unavailable' })
  })

  it('keeps Rotom attribution and provider identity on run projections', () => {
    const rotom = work({ providerId: 'rotom' })
    expect(backgroundWorkForRun(rotom, 'run-a')).toMatchObject({
      providerId: 'rotom', tasks: [{ taskId: 'a' }], taskStop: 'available'
    })
    expect(backgroundWorkByRun(rotom).map((entry) => entry.work.providerId)).toEqual(['rotom', 'rotom'])
  })
})
