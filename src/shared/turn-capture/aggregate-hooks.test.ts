import { describe, expect, it } from 'vitest'
import type { TraceEvent } from '../trace.js'
import { aggregateTurnEvidence } from './aggregate.js'

const hook = (id: string, extra: Partial<TraceEvent>): TraceEvent => ({
  id, runId: 'run', ts: new Date(0).toISOString(), kind: 'hook', stage: 'hook:Stop',
  hookId: id, hookEvent: 'Stop', hookOutcome: 'success', ...extra
})

describe('hook evidence', () => {
  it('counts a workspace recorder hook like any other hook', () => {
    const evidence = aggregateTurnEvidence({ events: [
      hook('recorder', { hookName: 'turn-recorder-v1', hookCommand: '.claude/hooks/scry-recorder.sh' }),
      hook('lint', { hookName: 'lint', hookCommand: 'npm run lint' })
    ] })
    expect(evidence.hooks.value?.map((call) => call.name).sort()).toEqual(['lint', 'turn-recorder-v1'])
  })
})
