import { describe, expect, it } from 'vitest'
import { PiSessionObserver, type PiWakeDecision } from './pi-session-observer'
import {
  PI_TASK_MODEL_ATTEMPT_ERROR_CLASSES,
  PiTaskState,
  normalizeTaskModelAttempts,
  parseAsyncSnapshot
} from './pi-task-state'

const WIDGET_PREFIX = 'PI_SUBAGENT_ASYNC_JSON:'

function widget(
  runs: Array<{ id: string; attemptId?: string; state: string; label?: string }>,
  generatedAt = 1
): Record<string, unknown> {
  return {
    type: 'extension_ui_request', method: 'setWidget', widgetKey: 'subagent-async',
    widgetLines: [WIDGET_PREFIX + JSON.stringify({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt,
      runs: runs.map((run) => ({ ...run, kind: 'subagent', label: run.label ?? run.id }))
    })]
  }
}

function notify(details: Record<string, unknown> | undefined, content = 'SECRET raw diagnostics'): Record<string, unknown> {
  return {
    type: 'message_end',
    message: {
      role: 'custom', customType: 'subagent-notify', display: true, content,
      ...(details ? { details } : {})
    }
  }
}

function boundObserver() {
  const wakes: PiWakeDecision[] = []
  const views: unknown[] = []
  const unlinked: Array<{ category: string; count: number; at: number }> = []
  const observer = new PiSessionObserver({
    now: () => 100,
    unlinkedNotificationSink: {
      recordUnlinkedNotification: (category, count, at) => unlinked.push({ category, count, at })
    }
  })
  observer.bind({
    sessionId: 'native-s', runId: 'scry-run', onWake: (wake) => wakes.push(wake), onView: (view) => views.push(view)
  })
  return { observer, wakes, views, unlinked }
}

function projection(observer: PiSessionObserver): string {
  return JSON.stringify([observer.tasks.snapshot(), observer.tasks.wire('native-s'), observer.sessionWork()])
}

describe('Pi unattributed native notifications', () => {
  it('keeps every notification without an exact task link private and never invents a result', () => {
    const { observer, wakes, views, unlinked } = boundObserver()
    observer.observe(widget([
      { id: 'r', attemptId: 'a1', state: 'running', label: 'scout' },
      { id: 'r', attemptId: 'a2', state: 'running', label: 'scout' }
    ], 1))
    observer.observe({ type: 'agent_settled' })
    const before = projection(observer)
    const viewsBefore = views.length
    const events: Record<string, unknown>[] = [
      notify(undefined),
      notify({ agent: 'scout', status: 'completed', runId: 'ghost', attemptId: 'ghost-attempt' }),
      notify({ agent: 'scout', status: 'completed', runId: 'r', attemptId: 'old-attempt' }),
      // Two attempts share the run id; an attemptless notification is ambiguous, never a guess.
      notify({ agent: 'scout', status: 'completed', runId: 'r' }),
      // Real grouped notification details use `items` and may carry only a label.
      notify({ items: [{ agent: 'scout', label: 'scout', status: 'completed' }] }),
      notify({ items: [{ agent: 'scout', status: 'completed', runId: 'r' }] })
    ]
    for (const event of events) {
      expect(observer.observe(event)).toBe('private')
      expect(projection(observer)).toBe(before)
      expect(views).toHaveLength(viewsBefore)
      expect(wakes).toEqual([])
    }
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(observer.tasks.task('r', 'a2')).toMatchObject({ state: 'running', evidence: 'confirmed' })
    expect(projection(observer)).not.toContain('SECRET')
    expect(projection(observer)).not.toContain('ghost')
    expect(unlinked).toEqual([
      { category: 'no_reference', count: 1, at: 100 },
      { category: 'unmatched', count: 1, at: 100 },
      { category: 'unmatched', count: 1, at: 100 },
      { category: 'ambiguous', count: 1, at: 100 },
      { category: 'no_reference', count: 1, at: 100 },
      { category: 'ambiguous', count: 1, at: 100 }
    ])
    observer.dispose()
  })

  it('keeps unlinked tallies private before a session binding exists', () => {
    const unlinked: Array<{ category: string; count: number; at: number }> = []
    const observer = new PiSessionObserver({
      now: () => 100,
      unlinkedNotificationSink: {
        recordUnlinkedNotification: (category, count, at) => unlinked.push({ category, count, at })
      }
    })
    expect(observer.observe(notify({ items: [{ runId: 'ghost' }] }))).toBe('private')
    expect(unlinked).toEqual([{ category: 'unmatched', count: 1, at: 100 }])
    expect(observer.tasks.snapshot().tasks).toEqual([])
    observer.dispose()
  })

  it('records mixed grouped items across unmatched and post-loss lifecycle without changing tasks or waking', () => {
    const { observer, wakes, unlinked } = boundObserver()
    observer.observe(widget([{ id: 'r', attemptId: 'a1', state: 'running', label: 'scout' }], 1))
    // Arrives before any matching task exists: kept as unmatched, never applied later.
    expect(observer.observe(notify({ items: [{ runId: 'late', attemptId: 'l1', status: 'completed' }] }))).toBe('private')
    expect(unlinked).toEqual([{ category: 'unmatched', count: 1, at: 100 }])
    observer.observe(widget([{ id: 'late', attemptId: 'l1', state: 'running', label: 'late' }], 2))
    expect(observer.tasks.task('late', 'l1')).toMatchObject({ state: 'running' })
    // A mixed group links one exact attempt and keeps the other two members unassociated.
    expect(observer.observe(notify({ items: [
      { agent: 'scout', status: 'completed', runId: 'r', attemptId: 'a1' },
      { agent: 'ghost', status: 'failed', runId: 'ghost-secret-id' },
      { agent: 'nameless', status: 'stopped' }
    ] }))).toBe('private')
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ state: 'complete' })
    expect(observer.tasks.task('late', 'l1')).toMatchObject({ state: 'running' })
    expect(observer.tasks.snapshot().tasks).toHaveLength(2)
    expect(unlinked.slice(1)).toEqual([
      { category: 'unmatched', count: 1, at: 100 },
      { category: 'no_reference', count: 1, at: 100 }
    ])
    // Post-loss evidence stays a classified record and cannot finish the live attempt.
    observer.tasks.lose(50)
    expect(observer.observe(notify({ items: [{ runId: 'late', attemptId: 'l1', status: 'completed' }] }))).toBe('private')
    expect(observer.tasks.task('late', 'l1')).toMatchObject({ state: 'running', evidence: 'lost', canStop: false })
    expect(unlinked.at(-1)).toEqual({ category: 'post_loss', count: 1, at: 100 })
    expect(wakes).toEqual([])
    expect(projection(observer)).not.toMatch(/SECRET|ghost-secret-id|ghost|nameless/)
    observer.dispose()
  })

  it('applies a linked real notification only to the exact attempt it names', () => {
    const { observer, unlinked } = boundObserver()
    observer.observe(widget([
      { id: 'r', attemptId: 'a1', state: 'running', label: 'scout' },
      { id: 'r', attemptId: 'a2', state: 'running', label: 'scout' }
    ], 1))
    expect(observer.observe(notify({ agent: 'scout', status: 'completed', runId: 'r', attemptId: 'a2' })))
      .toBe('private')
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ state: 'running' })
    expect(observer.tasks.task('r', 'a2')).toMatchObject({ state: 'complete' })

    // The real Rotom grouped notification carries per-item correlation in `details.items`.
    expect(observer.observe(notify({
      items: [{ agent: 'scout', status: 'failed', runId: 'r', attemptId: 'a1' }]
    }))).toBe('private')
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ state: 'failed' })
    expect(observer.tasks.task('r', 'a2')).toMatchObject({ state: 'complete' })

    // A late non-terminal notification cannot reopen a finished attempt.
    expect(observer.observe(notify({
      items: [{ agent: 'scout', status: 'running', runId: 'r', attemptId: 'a2' }]
    }))).toBe('private')
    expect(observer.tasks.task('r', 'a2')).toMatchObject({ state: 'complete' })
    expect(projection(observer)).not.toContain('SECRET')
    expect(unlinked).toEqual([])
    observer.dispose()
  })

  it('keeps terminal evidence from duplicate grouped members for the same attempt', () => {
    const { observer, unlinked } = boundObserver()
    observer.observe(widget([{ id: 'r', attemptId: 'a1', state: 'running', label: 'scout' }], 1))
    const revision = observer.tasks.revision
    expect(observer.observe(notify({ items: [
      { agent: 'scout', status: 'completed', runId: 'r', attemptId: 'a1' },
      { agent: 'scout', status: 'running', runId: 'r', attemptId: 'a1' }
    ] }))).toBe('private')
    expect(observer.tasks.task('r', 'a1')).toMatchObject({ state: 'complete', canStop: false })
    expect(observer.tasks.revision).toBeGreaterThan(revision)
    expect(unlinked).toEqual([])
    expect(projection(observer)).not.toContain('SECRET')
    observer.dispose()
  })

  it('treats a runId attemptId placeholder as attemptless for a single promoted attempt but never guesses among parallel attempts', () => {
    const ambiguous = boundObserver()
    ambiguous.observer.observe(widget([
      { id: 'r', attemptId: 'a1', state: 'running', label: 'scout' },
      { id: 'r', attemptId: 'a2', state: 'running', label: 'scout' }
    ], 1))
    expect(ambiguous.observer.observe(notify({ agent: 'scout', status: 'completed', runId: 'r', attemptId: 'r' })))
      .toBe('private')
    expect(ambiguous.observer.tasks.task('r', 'a1')).toMatchObject({ state: 'running' })
    expect(ambiguous.observer.tasks.task('r', 'a2')).toMatchObject({ state: 'running' })
    expect(ambiguous.unlinked).toEqual([{ category: 'ambiguous', count: 1, at: 100 }])
    expect(ambiguous.wakes).toEqual([])
    ambiguous.observer.dispose()

    const single = boundObserver()
    single.observer.observe(widget([
      { id: 'r', attemptId: 'a1', state: 'running', label: 'scout' }
    ], 1))
    expect(single.observer.observe(notify({ agent: 'scout', status: 'completed', runId: 'r', attemptId: 'r' })))
      .toBe('private')
    expect(single.observer.tasks.task('r', 'a1')).toMatchObject({ state: 'complete' })
    expect(single.observer.tasks.task('r', 'r')).toBeUndefined()
    expect(single.unlinked).toEqual([])
    expect(projection(single.observer)).not.toContain('SECRET')
    single.observer.dispose()
  })

  it('does not turn a notification after process loss into success', () => {
    const { observer, unlinked } = boundObserver()
    observer.observe(widget([{ id: 'r', attemptId: 'a1', state: 'running', label: 'scout' }], 1))
    observer.tasks.lose(50)
    const before = projection(observer)
    expect(observer.observe(notify({ agent: 'scout', status: 'completed', runId: 'r', attemptId: 'a1' })))
      .toBe('private')
    expect(projection(observer)).toBe(before)
    expect(observer.tasks.task('r', 'a1')).toMatchObject({
      state: 'running', evidence: 'lost', canInspect: false, canStop: false
    })
    expect(unlinked).toEqual([{ category: 'post_loss', count: 1, at: 100 }])
    observer.dispose()
  })
})

describe('Pi model attempt error classification', () => {
  it('classifies arbitrary error text structurally and never forwards the raw text', () => {
    const texts = [
      'Invalid API key 9f8e7d6c5b4a2f109e8d7c6b5a4f3e2d',
      'SECRET raw diagnostics',
      'failed reading /Users/alice/private/key.txt'
    ]
    const failed = normalizeTaskModelAttempts(texts.map((error) => ({ success: false, exitCode: 1, error })))!
    // Different wording with the same structure yields the same finite classification.
    expect(failed.map((attempt) => attempt.error)).toEqual(texts.map(() => 'nonzero_exit'))
    for (const attempt of failed) expect(PI_TASK_MODEL_ATTEMPT_ERROR_CLASSES).toContain(attempt.error)

    const reported = normalizeTaskModelAttempts([
      { success: false, error: 'Invalid API key 9f8e7d6c5b4a2f109e8d7c6b5a4f3e2d' },
      { success: true, exitCode: 0, error: 'SECRET raw diagnostics' }
    ])!
    expect(reported.map((attempt) => attempt.error)).toEqual(['reported', 'reported'])
    for (const attempt of reported) expect(PI_TASK_MODEL_ATTEMPT_ERROR_CLASSES).toContain(attempt.error)

    const absent = normalizeTaskModelAttempts([
      { success: false },
      { success: false, error: '   ' },
      { success: true, exitCode: 0, error: '' }
    ])!
    for (const attempt of absent) expect(attempt).not.toHaveProperty('error')
    expect(normalizeTaskModelAttempts(failed)).toEqual(failed)
  })

  it('keeps classified errors in every task projection instead of credentials or diagnostics', () => {
    const state = new PiTaskState()
    const parsed = parseAsyncSnapshot({
      kind: 'pi-subagents.async-status-snapshot', version: 1, generatedAt: 1,
      runs: [{
        id: 'r', attemptId: 'a1', kind: 'subagent', state: 'failed', label: 'worker',
        modelAttempts: [{
          model: 'fixture/model-a', success: false, exitCode: 1,
          error: 'Invalid API key 9f8e7d6c5b4a2f109e8d7c6b5a4f3e2d'
        }]
      }]
    })!
    state.applySnapshot(parsed, 1, { source: 'bridge', complete: true, scope: { kind: 'session' } })
    state.applyTaskEvent({
      type: 'terminal', runId: 'e', attemptId: 'e1', state: 'failed', at: 2,
      modelAttempts: [{ model: 'fixture/model-b', success: false, error: 'SECRET raw diagnostics' }]
    })
    const views = JSON.stringify([state.snapshot(), state.wire('s'), state.backgroundWork(3, 'waiting')])
    for (const fragment of ['Invalid API key', '9f8e7d6c5b4a2f109e8d7c6b5a4f3e2d', 'SECRET', 'raw diagnostics']) {
      expect(views).not.toContain(fragment)
    }
    expect(state.task('r', 'a1')?.modelAttempts?.[0]?.error).toBe('nonzero_exit')
    expect(state.task('e', 'e1')?.modelAttempts?.[0]?.error).toBe('reported')
  })
})
