import { describe, expect, it } from 'vitest'
import { backgroundWorkByRun, backgroundWorkForRun, type BackgroundTask, type BackgroundWork } from './background-work'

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

  it('keeps an unattributed Pi task off every run card instead of broadcasting it', () => {
    const unattributed = work({ tasks: [task({ taskId: 'legacy' })] })
    expect(backgroundWorkForRun(unattributed, 'run-a').tasks).toEqual([])
  })

  it('does not change the session-wide projection for providers without run attribution', () => {
    const qoder = work({ providerId: 'qoder' })
    expect(backgroundWorkForRun(qoder, 'run-a').tasks.map((row) => row.taskId)).toEqual(['a', 'b'])
  })
})
