import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { TraceEvent } from '@shared/trace'
import type { Turn } from '../format'
import { RESUME_FALLBACK_COPY, TURN_FLOW_COPY } from '../constants/copy'
import { REWIND_COPY } from '../constants/rollback-copy'
import { AssistantTurn } from './ChatTurnAssistant'

const items: TraceEvent[] = Array.from({ length: 101 }, (_, index) => ({
  id: `text-${index}`,
  runId: 'large-turn',
  ts: '2026-01-01T00:00:00.000Z',
  kind: 'model',
  stage: 'text',
  text: index === 0 ? 'earliest archived evidence' : index === 100 ? 'latest archived evidence' : `middle ${index}`
}))
const turn: Turn = { runId: 'large-turn', userText: 'large turn', done: true, items }
const render = (value: Turn, selectedId: string | null = null) => renderToStaticMarkup(
  <AssistantTurn turn={value} selectedId={selectedId} onSelect={() => {}} />
)

describe('large completed turn flow window', () => {
  it('renders the recent evidence first with an explicit earlier-activity control', () => {
    const html = render(turn)
    expect(html).toContain(TURN_FLOW_COPY.showEarlier(85))
    expect(html).not.toContain('earliest archived evidence')
    expect(html).toContain('latest archived evidence')
  })

  it('reveals the full flow when an earlier event is selected', () => {
    const html = render(turn, 'text-0')
    expect(html).toContain('earliest archived evidence')
    expect(html).not.toContain(TURN_FLOW_COPY.showEarlier(85))
  })

  it('never windows an active turn', () => {
    const html = render({ ...turn, done: false })
    expect(html).toContain('earliest archived evidence')
    expect(html).not.toContain(TURN_FLOW_COPY.showEarlier(85))
  })

  it('bounds a large completed model response behind an explicit reveal control', () => {
    const text = `${'visible '.repeat(1_000)}HIDDEN_TAIL${' hidden'.repeat(4_000)}`
    const html = render({
      runId: 'large-text',
      userText: 'large text',
      done: true,
      items: [{ id: 'large-text-event', runId: 'large-text', ts: '2026-01-01T00:00:00.000Z', kind: 'model', stage: 'text', text }]
    })
    expect(html).toContain('visible')
    expect(html).not.toContain('HIDDEN_TAIL')
    expect(html).toContain('显示完整回复')
  })
})

// G6: 倒回对话 is offered on the turn it would discard, so it must not depend on the fork button.
// A busy session has no fork handler, and the entry still has to be there saying why it waits.
describe('rewind entry on a busy session', () => {
  const busy = { runId: 'run-1', userText: 'question', done: true, items: [], providerTurnId: 'provider-1' } as Turn
  const markup = (value: Turn) => renderToStaticMarkup(
    <AssistantTurn turn={value} selectedId={null} onSelect={() => {}} rewindAvailable rewindBusy />
  )

  it('shows the entry with the reason instead of dropping it', () => {
    const html = markup(busy)
    expect(html).toContain(REWIND_COPY.action)
    expect(html).toContain(REWIND_COPY.busy)
  })

  it('shows nothing for a turn with no native boundary', () => {
    expect(markup({ ...busy, providerTurnId: undefined })).not.toContain(REWIND_COPY.action)
  })

  it('leaves no empty row when this host cannot serve the op', () => {
    const html = renderToStaticMarkup(
      <AssistantTurn turn={busy} selectedId={null} onSelect={() => {}} rewindBusy />
    )
    expect(html).not.toContain(REWIND_COPY.action)
    expect(html).not.toContain('turn-branch-row')
  })
})

// C4: a turn that continued in a new native session says so in the transcript, because the user
// never confirmed a second session and would otherwise read the answer as a plain resume.
describe('resume fallback note', () => {
  const fallbackTurn: Turn = {
    runId: 'fallback-run',
    userText: '接着回答',
    done: true,
    items: [
      {
        id: 'fallback-event', runId: 'fallback-run', ts: '2026-01-01T00:00:00.000Z',
        kind: 'harness', stage: 'runtime:provider_resume_fallback', text: RESUME_FALLBACK_COPY.note
      },
      { id: 'answer', runId: 'fallback-run', ts: '2026-01-01T00:00:01.000Z', kind: 'model', stage: 'text', text: 'answer' }
    ]
  }

  it('renders the note where the turn is', () => {
    const html = render(fallbackTurn)
    expect(html).toContain(RESUME_FALLBACK_COPY.note)
    expect(html).toContain('answer')
  })

  it('renders no note for an ordinary turn', () => {
    expect(render(turn)).not.toContain(RESUME_FALLBACK_COPY.note)
  })
})

describe('background work attribution', () => {
  const work = {
    providerId: 'pi' as const,
    phase: 'waiting' as const,
    quiet: false,
    lastEventAt: 0,
    revision: 1,
    coverage: 'partial' as const,
    taskStop: 'unavailable' as const,
    tasks: [{
      taskId: 'worker', attemptId: 'worker', originRunId: 'origin-run', toolUseId: 'worker',
      tool: 'Agent' as const, description: 'worker', observedAt: 0, canInspect: false, canStop: false,
      state: 'running' as const
    }]
  }

  const recorded = (runId: string) => [{
    id: 'bg', runId, ts: '2026-01-01T00:00:00.000Z', kind: 'harness' as const,
    stage: 'runtime:background_work' as const,
    backgroundWork: { ...work, tasks: [] }
  }]

  it('does not show another run task on an ordinary turn', () => {
    const html = renderToStaticMarkup(
      <AssistantTurn
        turn={{ runId: 'reply-run', userText: 'reply', done: true, items: recorded('reply-run') }}
        selectedId={null}
        onSelect={() => {}}
        backgroundWorkOverride={work}
      />
    )
    expect(html).not.toContain('worker')
  })

  it('shows the task on the run that launched it', () => {
    const html = renderToStaticMarkup(
      <AssistantTurn
        turn={{ runId: 'origin-run', userText: 'launch', done: true, items: recorded('origin-run') }}
        selectedId={null}
        onSelect={() => {}}
        backgroundWorkOverride={work}
      />
    )
    expect(html).toContain('worker')
  })

  it('shows Rotom background work on its own run with Rotom attribution', () => {
    const rotomWork = { ...work, providerId: 'rotom' as const }
    const html = renderToStaticMarkup(
      <AssistantTurn
        turn={{ runId: 'origin-run', userText: 'launch', done: true, items: recorded('origin-run') }}
        selectedId={null}
        onSelect={() => {}}
        backgroundWorkOverride={rotomWork}
      />
    )
    expect(html).toContain('worker')
    expect(html).toContain('Rotom')
  })
})
