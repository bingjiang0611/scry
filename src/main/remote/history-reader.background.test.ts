import { describe, expect, it } from 'vitest'
import { backgroundSummary, latestBackground } from './history-reader'
import type { BackgroundWork } from '../../shared/background-work'
import type { TraceEvent } from '../../shared/trace'

function task(index: number, description = `worker ${index}`) {
  return {
    taskId: `t${index}`,
    toolUseId: `u${index}`,
    tool: 'Bash' as const,
    description,
    observedAt: index,
    kind: 'subagent' as const
  }
}

function work(overrides: Partial<BackgroundWork> = {}): BackgroundWork {
  return {
    providerId: 'pi',
    phase: 'working',
    quiet: false,
    lastEventAt: 1,
    coverage: 'partial',
    taskStop: 'available',
    tasks: [task(1)],
    ...overrides
  }
}

function event(backgroundWork: BackgroundWork): TraceEvent {
  return { backgroundWork } as unknown as TraceEvent
}

describe('Pi remote background projection', () => {
  it('projects only bounded display fields', () => {
    expect(backgroundSummary(work())).toEqual({
      source: 'pi',
      state: 'working',
      count: 1,
      tasks: [{ name: 'worker 1', kind: 'subagent' }],
      truncated: false
    })
    expect(backgroundSummary(work({ tasks: [] }))).toBeUndefined()
  })

  it('caps tasks and count and strips control characters', () => {
    const tasks = Array.from({ length: 40 }, (_unused, index) => task(index, `\tworker ${index}\n`))
    const summary = backgroundSummary(work({ tasks }))
    expect(summary).toMatchObject({ source: 'pi', count: 32, truncated: true })
    expect(summary?.tasks).toHaveLength(8)
    expect(summary?.tasks[0].name).toBe('worker 0')
    expect(summary?.tasks[0].name).not.toContain('\t')
    const long = backgroundSummary(work({ tasks: [task(0, 'x'.repeat(100))] }))
    expect(long?.tasks[0].name).toHaveLength(80)
  })

  it('reads the latest Pi event and ignores other providers', () => {
    const pi = work()
    const qoder = work({ providerId: 'qoder' })
    expect(latestBackground([{ items: [event(qoder)] }])).toBeUndefined()
    expect(latestBackground([{ items: [event(pi)] }])).toEqual(backgroundSummary(pi))
    const later = work({ tasks: [task(2)] })
    expect(latestBackground([{ items: [event(pi)] }, { items: [event(later)] }])?.tasks[0].name).toBe('worker 2')
  })

  it('projects Rotom background work with its own source identity', () => {
    const rotom = work({ providerId: 'rotom' })
    expect(backgroundSummary(rotom)).toMatchObject({ source: 'rotom', state: 'working', count: 1 })
    expect(latestBackground([{ items: [event(work())] }, { items: [event(rotom)] }])).toMatchObject({ source: 'rotom' })
    expect(latestBackground([{ items: [event(rotom)] }, { items: [event(work())] }])).toMatchObject({ source: 'pi' })
  })

  it('inherits archived work only when the newer source has no background event', () => {
    const archived = () => backgroundSummary(work({ providerId: 'rotom' }))
    const clear = event(work({ providerId: 'rotom', phase: 'inactive', complete: true, tasks: [] }))
    const partial = event(work({ providerId: 'rotom', phase: 'inactive', complete: false, tasks: [] }))
    expect(latestBackground([{ items: [] }], archived)).toEqual(archived())
    expect(latestBackground([{ items: [partial] }], archived)).toEqual(archived())
    const initial = event(work({ providerId: 'rotom', lastEventAt: 0, complete: true, tasks: [] }))
    expect(latestBackground([{ items: [initial] }], archived)).toEqual(archived())
    expect(latestBackground([{ items: [event(work({ tasks: [] }))] }], archived)).toEqual(archived())
    expect(latestBackground([{ items: [clear, partial] }], archived)).toBeUndefined()
    expect(latestBackground([{ items: [clear] }, { items: [] }], archived)).toBeUndefined()
  })
})
