import { describe, expect, it } from 'vitest'
import type { TraceEvent } from '../shared/trace'
import { appendedText, boundMarker } from './daemon-run-evidence'

const marker = (scryRunId: string) => JSON.stringify({ event: 'bound', ledgerRunId: 'ledger-1', scryRunId, cwd: '/w', providerId: 'codex' })

describe('bind marker', () => {
  it('accepts the canonical ids the daemon mints for runs it dispatches', () => {
    expect(boundMarker(marker('remote-run-mw6osn9o-0'))?.scryRunId).toBe('remote-run-mw6osn9o-0')
    expect(boundMarker(marker('run-mw6osn9o-12'))?.scryRunId).toBe('run-mw6osn9o-12')
  })

  it('accepts a conversation run, whose canonical id is the conversation turn run id', () => {
    // The in-process App already runs conversation turns under this UUID; a daemon send
    // keeps it, so a window that refused the shape would never bind the run.
    const turn = '3f2b8c1d-5e6a-4b7c-8d9e-0f1a2b3c4d5e'
    expect(boundMarker(marker(turn))).toMatchObject({ scryRunId: turn, ledgerRunId: 'ledger-1', cwd: '/w' })
  })

  it('refuses anything else as a run id', () => {
    for (const id of ['', '../etc', 'run-', 'not a run', `${'a'.repeat(200)}`]) expect(boundMarker(marker(id))).toBeUndefined()
    expect(boundMarker('{"event":"started"}')).toBeUndefined()
    expect(boundMarker('not json')).toBeUndefined()
  })
})

const event = (overrides: Partial<TraceEvent>): TraceEvent => ({
  id: 'e1', ts: '2026-12-17T00:00:00.000Z', runId: 'run-1', kind: 'model', ...overrides
} as TraceEvent)

describe('appendedText', () => {
  it('reports thinking growth as a thinking tail', () => {
    const previous = event({ stage: 'thinking', thinking: 'There' })
    const next = event({ stage: 'thinking', thinking: "There's more" })
    expect(appendedText(previous, next)).toEqual({ stage: 'thinking', text: "'s more", at: 12 })
  })

  it('still reports text growth as a text delta tail', () => {
    const previous = event({ stage: 'text', text: 'Hel' })
    const next = event({ stage: 'text', text: 'Hello' })
    expect(appendedText(previous, next)).toEqual({ stage: 'text_delta', text: 'lo', at: 5 })
  })

  it('rejects rewritten or non-growing thinking', () => {
    const previous = event({ stage: 'thinking', thinking: 'There' })
    expect(appendedText(previous, event({ stage: 'thinking', thinking: 'Other' }))).toBeUndefined()
    expect(appendedText(previous, event({ stage: 'thinking', thinking: 'There' }))).toBeUndefined()
  })
})
