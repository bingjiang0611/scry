import { describe, expect, it } from 'vitest'
import { evidenceStatusMap, isAgentTurnRecord, unwritableTerminationFields, validateAgentTurnRecord } from './turn-record'
import { creditUsageEvidence } from './credit-usage'

const availableEmpty = () => ({
  status: 'available',
  quality: 'exact',
  source: ['fixture'],
  value: []
})

function record(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    recordKind: 'agent_turn',
    sequence: 1,
    recordId: 'record-1',
    recorderVersion: '0.2.6',
    workspace: { id: 'fixture', root: '/repo' },
    provider: { id: 'codex' },
    sessionId: 'session-1',
    generation: 1,
    turnIndex: 1,
    startedAt: '2026-01-01T00:00:00.000Z',
    completedAt: '2026-01-01T00:00:01.000Z',
    durationMs: 1_000,
    status: 'completed',
    user: { status: 'available', quality: 'exact', source: ['fixture'], value: { text: 'x' } },
    assistant: { status: 'available', quality: 'exact', source: ['fixture'], value: { text: 'y' } },
    tools: availableEmpty(),
    skills: availableEmpty(),
    mcps: availableEmpty(),
    hooks: availableEmpty(),
    usage: { status: 'unavailable', quality: 'unavailable', source: [] },
    files: availableEmpty(),
    diff: availableEmpty(),
    dangerousOperations: availableEmpty(),
    errors: availableEmpty()
  }
}

describe('AgentTurnRecord strict schema-v1 validation', () => {
  it('keeps a record with an unfamiliar omission code valid and preserves the code as written', () => {
    const future = record()
    future.usage = {
      status: 'unavailable',
      quality: 'unavailable',
      source: ['provider_transcript+lifecycle_hooks'],
      omissionReason: 'a newer recorder explained this gap with a code this build does not know',
      omissionCodes: ['some_future_code']
    }
    expect(isAgentTurnRecord(future)).toBe(true)
    const validation = validateAgentTurnRecord(future)
    expect(validation.ok).toBe(true)
    if (validation.ok) expect(validation.record.usage.omissionCodes).toEqual(['some_future_code'])
    // The list itself still has to be a bounded, unique set of non-empty strings.
    for (const codes of [[], ['a', 'a'], [''], [7], Array.from({ length: 17 }, (_, index) => `code_${index}`)]) {
      expect(isAgentTurnRecord({ ...future, usage: { ...(future.usage as object), omissionCodes: codes } })).toBe(false)
    }
  })

  it('keeps legacy root prompts valid while validating supplemental Steer status and image identity', () => {
    const steer = { messageId: 'message-1', prompt: 'supplement', status: 'unknown', message: 'native response unconfirmed', attachments: [{ name: 'screen.png', mimeType: 'image/png', size: 9, sha256: `sha256:${'a'.repeat(64)}` }] }
    const withSteer = (value: unknown) => ({ ...record(), user: { status: 'available', quality: 'exact', source: ['scry_provider_adapter'], value: { text: 'original', steers: [value] } } })
    expect(isAgentTurnRecord(record())).toBe(true)
    expect(isAgentTurnRecord(withSteer(steer))).toBe(true)
    expect(isAgentTurnRecord(withSteer({ ...steer, status: 'completed' }))).toBe(false)
    expect(isAgentTurnRecord(withSteer({ ...steer, status: ['accepted'] }))).toBe(false)
    expect(isAgentTurnRecord(withSteer({ ...steer, attachments: [{ ...steer.attachments[0], mimeType: ['image/png'] }] }))).toBe(false)
    expect(isAgentTurnRecord(withSteer({ ...steer, attachments: [{ ...steer.attachments[0], sha256: 'fake hash' }] }))).toBe(false)
    expect(isAgentTurnRecord(withSteer({ ...steer, attachments: [{ ...steer.attachments[0], size: -1 }] }))).toBe(false)
  })

  it('keeps legacy records valid and validates independent credits without accepting USD/unit/provider confusion', () => {
    expect(isAgentTurnRecord(record())).toBe(true)
    const valid = record()
    valid.provider = { id: 'qoder' }
    const credits = creditUsageEvidence([{ id: 'request', runId: 'run', credits: 1.25 }], 'qoder_sdk')
    valid.usage = { status: 'partial', quality: 'exact', source: ['qoder_sdk'], value: { credits }, omissionReason: 'main requests only' }
    expect(isAgentTurnRecord(valid)).toBe(true)
    for (const value of [{ ...credits.value, unit: 'usd' }, { ...credits.value, amount: -1 }, { ...credits.value, amount: Infinity }]) {
      expect(isAgentTurnRecord({ ...valid, usage: { ...valid.usage as object, value: { credits: { ...credits, value } } } })).toBe(false)
    }
    expect(isAgentTurnRecord({ ...valid, provider: { id: 'codex' } })).toBe(false)
  })

  it('accepts Qoder credits on a Pi turn only from Pi native observation', () => {
    const valid = record()
    const piCredits = creditUsageEvidence([{ id: 'request', runId: 'run', credits: 5.3 }], 'pi_qoder_credit_observation')
    const withCredits = (credits: unknown) => ({
      ...valid,
      provider: { id: 'pi' },
      usage: { status: 'partial', quality: 'exact', source: ['pi_qoder_credit_observation'], value: { credits }, omissionReason: 'main requests only' }
    })
    expect(isAgentTurnRecord(withCredits(piCredits))).toBe(true)
    const qoderObserved = creditUsageEvidence([{ id: 'request', runId: 'run', credits: 1.25 }], 'qoder_sdk')
    expect(isAgentTurnRecord(withCredits(qoderObserved))).toBe(false)
    expect(isAgentTurnRecord({
      ...withCredits(piCredits),
      provider: { id: 'qoder' }
    })).toBe(false)
    expect(isAgentTurnRecord({ ...withCredits(piCredits), provider: { id: 'claude' } })).toBe(false)
  })

  it.each([
    ['durationMs', Number.NaN],
    ['status', 'unknown'],
    ['startedAt', 'not-a-date'],
    ['recorderVersion', '']
  ])('rejects malformed top-level %s', (field, value) => {
    const malformed = record()
    malformed[field] = value
    const result = validateAgentTurnRecord(malformed)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues.some((issue) => issue.path === `$.${field}`)).toBe(true)
  })

  it('binds provider.modelStatus to the observed model instead of allowing silent absence', () => {
    const observed = record()
    observed.provider = { id: 'codex', model: 'gpt-6-astra', modelStatus: 'observed', modelSource: 'provider_model_event' }
    expect(isAgentTurnRecord(observed)).toBe(true)

    const billed = record()
    billed.provider = { id: 'codex', model: 'gpt-6-astra', modelStatus: 'observed', modelSource: 'usage_event' }
    expect(isAgentTurnRecord(billed)).toBe(true)

    for (const status of ['unobserved', 'incomplete', 'conflict']) {
      const gap = record()
      gap.provider = { id: 'codex', modelStatus: status, modelOmissionReason: 'provider exposed no model id' }
      expect(isAgentTurnRecord(gap)).toBe(true)

      const withModel = record()
      withModel.provider = { id: 'codex', model: 'gpt-6-astra', modelStatus: status, modelOmissionReason: 'x' }
      expect(isAgentTurnRecord(withModel)).toBe(false)
      const withSource = record()
      withSource.provider = { id: 'codex', modelStatus: status, modelSource: 'usage_event', modelOmissionReason: 'x' }
      expect(isAgentTurnRecord(withSource)).toBe(false)
      const withoutReason = record()
      withoutReason.provider = { id: 'codex', modelStatus: status }
      expect(isAgentTurnRecord(withoutReason)).toBe(false)
    }

    const observedWithoutModel = record()
    observedWithoutModel.provider = { id: 'codex', modelStatus: 'observed', modelSource: 'usage_event' }
    expect(isAgentTurnRecord(observedWithoutModel)).toBe(false)
    const sourceWithoutStatus = record()
    sourceWithoutStatus.provider = { id: 'codex', model: 'gpt-6-astra', modelSource: 'usage_event' }
    expect(isAgentTurnRecord(sourceWithoutStatus)).toBe(false)
    expect(isAgentTurnRecord(record())).toBe(true)
  })

  it('only accepts a structural turn role, never a role without observation', () => {
    const observed = record()
    observed.turnRoleStatus = 'observed'
    observed.turnRole = { role: 'approval', source: 'codex-guardian', parentId: 'turn-1', reviewedSessionId: 'session-9' }
    expect(isAgentTurnRecord(observed)).toBe(true)

    for (const status of ['unobserved', 'conflict']) {
      const gap = record()
      gap.turnRoleStatus = status
      expect(isAgentTurnRecord(gap)).toBe(true)
      const withRole = record()
      withRole.turnRoleStatus = status
      withRole.turnRole = { role: 'main', source: 'host' }
      expect(isAgentTurnRecord(withRole)).toBe(false)
    }

    const roleWithoutStatus = record()
    roleWithoutStatus.turnRole = { role: 'main', source: 'host' }
    expect(isAgentTurnRecord(roleWithoutStatus)).toBe(false)

    const prose = record()
    prose.turnRoleStatus = 'observed'
    prose.turnRole = { role: 'approval history for command ...', source: 'text-regex' }
    expect(isAgentTurnRecord(prose)).toBe(false)
  })

  it('rejects impossible evidence state/value combinations and malformed nested calls', () => {
    const missingValue = record()
    missingValue.tools = { status: 'available', quality: 'exact', source: ['fixture'] }
    expect(isAgentTurnRecord(missingValue)).toBe(false)

    const malformedCall = record()
    malformedCall.tools = {
      status: 'partial',
      quality: 'exact',
      source: ['fixture'],
      omissionReason: 'bounded',
      value: [{ name: 'Bash', status: 'invented' }]
    }
    expect(isAgentTurnRecord(malformedCall)).toBe(false)
  })

  it('validates complete intervention request/response contracts', () => {
    const valid = record()
    valid.interventions = {
      status: 'available',
      quality: 'exact',
      source: ['fixture'],
      value: [{
        kind: 'clarification',
        source: 'AskUserQuestion',
        resolution: 'answered',
        openedAt: '2026-01-01T00:00:00.000Z',
        closedAt: '2026-01-01T00:00:01.000Z',
        durationMs: 1_000,
        request: {
          runId: 'run-1',
          questionId: 'question-1',
          providerId: 'codex',
          questionKind: 'clarification',
          questions: [{
            question: 'Proceed?',
            header: 'Decision',
            options: [{ label: 'Yes', description: 'Continue' }],
            multiSelect: false
          }]
        },
        response: {
          runId: 'run-1',
          questionId: 'question-1',
          behavior: 'answered',
          answers: { 'Proceed?': 'Yes' }
        }
      }]
    }
    expect(isAgentTurnRecord(valid)).toBe(true)

    const missingQuestions = structuredClone(valid)
    ;((missingQuestions.interventions as { value: Array<{ request: Record<string, unknown> }> }).value)[0].request = {}
    expect(isAgentTurnRecord(missingQuestions)).toBe(false)

    const mismatchedResponse = structuredClone(valid)
    ;((mismatchedResponse.interventions as { value: Array<{ response: { questionId: string } }> }).value)[0].response.questionId = 'other'
    expect(isAgentTurnRecord(mismatchedResponse)).toBe(false)
  })

  it('reports modelSegments in the unified evidence map without rejecting older omission', () => {
    const legacy = record()
    if (!isAgentTurnRecord(legacy)) throw new Error('legacy fixture should remain valid')
    expect(evidenceStatusMap(legacy).modelSegments).toBe('unavailable/unavailable')
  })
})

describe('AgentTurnRecord model timing compatibility', () => {
  it('accepts old schema v1 records that predate modelTiming', () => {
    expect(isAgentTurnRecord(record())).toBe(true)
  })

  it('accepts valid optional compactions and rejects malformed token counts', () => {
    const valid = record()
    valid.compactions = {
      status: 'available',
      quality: 'exact',
      source: ['fixture'],
      value: [{
        eventId: 'compact-1',
        at: '2026-01-01T00:00:00.000Z',
        trigger: 'auto',
        preTokens: 100,
        postTokens: 20
      }]
    }
    expect(isAgentTurnRecord(valid)).toBe(true)

    const malformed = structuredClone(valid)
    ;((malformed.compactions as { value: Array<{ preTokens: number }> }).value)[0].preTokens = -1
    expect(isAgentTurnRecord(malformed)).toBe(false)
  })

  it('accepts valid optional timing and rejects malformed timing instead of treating it as zero', () => {
    const valid = record()
    valid.modelTiming = {
      status: 'available',
      quality: 'estimated',
      source: ['scry_provider_adapter'],
      value: {
        method: 'response_intervals',
        cumulativeMs: 500,
        occupiedMs: 500,
        overlapMs: 0,
        totalCalls: 1,
        timedCalls: 1,
        root: { totalCalls: 1, timedCalls: 1, cumulativeMs: 500 },
        subagents: { totalCalls: 0, timedCalls: 0 },
        calls: [{
          responseId: 'response-1',
          scope: 'root',
          completedAt: '2026-01-01T00:00:00.500Z',
          durationMs: 500,
          source: 'observed',
          boundary: 'turn_or_activity_end'
        }]
      }
    }
    expect(isAgentTurnRecord(valid)).toBe(true)

    const malformed = structuredClone(valid)
    ;((malformed.modelTiming as { value: { cumulativeMs: unknown } }).value).cumulativeMs = -1
    expect(isAgentTurnRecord(malformed)).toBe(false)
  })

  it('accepts valid optional model segments and rejects malformed ordering', () => {
    const valid = record()
    valid.modelSegments = {
      status: 'available',
      quality: 'exact',
      source: ['fixture'],
      value: [{ order: 0, at: '2026-01-01T00:00:00.000Z', kind: 'text', text: 'working' }]
    }
    expect(isAgentTurnRecord(valid)).toBe(true)

    const malformed = structuredClone(valid)
    ;((malformed.modelSegments as { value: Array<{ order: number }> }).value)[0].order = -1
    expect(isAgentTurnRecord(malformed)).toBe(false)
  })

  it('tolerates opaque termination reasons on read while restricting write-side termination enums', () => {
    const withCause = record()
    withCause.termination = {
      status: 'partial',
      quality: 'estimated',
      source: ['lifecycle_hooks'],
      omissionReason: 'host exited',
      value: {
        reason: 'expired',
        cause: 'host_exited',
        completedAtSource: 'last_observed_activity',
        observedAt: '2026-01-01T00:31:00.000Z'
      }
    }
    expect(isAgentTurnRecord(withCause)).toBe(true)
    expect(unwritableTerminationFields(withCause)).toEqual([])

    const futureOpaque = structuredClone(withCause)
    ;(futureOpaque.termination as { value: Record<string, unknown> }).value.reason = 'future_reason_v2'
    ;(futureOpaque.termination as { value: Record<string, unknown> }).value.cause = 'future_cause_v2'
    expect(isAgentTurnRecord(futureOpaque)).toBe(true)
    expect(unwritableTerminationFields(futureOpaque)).toEqual(['reason:future_reason_v2', 'cause:future_cause_v2'])

    for (const badToken of ['', '   ', 'line1\nline2', 'x'.repeat(65), 123]) {
      const badReason = structuredClone(withCause)
      ;(badReason.termination as { value: Record<string, unknown> }).value.reason = badToken
      expect(isAgentTurnRecord(badReason)).toBe(false)

      const badCause = structuredClone(withCause)
      ;(badCause.termination as { value: Record<string, unknown> }).value.cause = badToken
      expect(isAgentTurnRecord(badCause)).toBe(false)
    }
  })
})
