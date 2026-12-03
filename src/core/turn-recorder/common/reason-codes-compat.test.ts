import { describe, expect, it } from 'vitest'
import {
  DIFF_REASON_CODES,
  LEGACY_DIFF_OMISSION_CODES,
  OMISSION_CODES_READ_LIMIT,
  REASON_CODES,
  REASON_CODES_READ_LIMIT,
  SEAL_REASON_CODES,
  USAGE_REASON_CODES,
  WRITABLE_OMISSION_CODES,
  WRITABLE_REASON_CODES
} from './turn-record-contracts'
import { NOT_SAMPLED_REPOSITORY_LOCATION } from './turn-repository-location'
import { evidenceCodeFields, evidenceReasonCodes, isAgentTurnRecord, partial, unavailable } from './turn-record'
import { unwritableOmissionCodes, unwritableReasonCodes } from './turn-evidence-validation'

const LEGACY_WHITELIST = [
  'baseline_after_turn_start',
  'continuation_no_baseline',
  'diff_exclude',
  'untracked_limit',
  'patch_policy',
  'patch_budget',
  'patch_deadline',
  'patch_git_error',
  'patch_truncated',
  'patch_unavailable',
  'snapshot_unavailable'
]

const KNOWN_REASON_CODES = [
  ...LEGACY_WHITELIST,
  'diff_disabled', 'not_git', 'discovery_depth_limited', 'snapshot_not_captured', 'forced_seal',
  'transcript_unmatched', 'transcript_unavailable', 'initialization_interrupted', 'outside_workspace_write',
  'usage_baseline_missing', 'provider_unsupported', 'usage_unavailable',
  'superseded_seal_failed'
]

function legacyIsEvidence(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const raw = value as Record<string, unknown>
  if (!['available', 'partial', 'disabled', 'unavailable'].includes(String(raw.status))) return false
  if (!['exact', 'estimated', 'inferred', 'unavailable'].includes(String(raw.quality))) return false
  if (!Array.isArray(raw.source) || !raw.source.every(source => typeof source === 'string' && source.length > 0)) return false
  if (raw.omissionReason !== undefined && (typeof raw.omissionReason !== 'string' || raw.omissionReason.length === 0)) return false
  if (raw.omissionCodes !== undefined && (!Array.isArray(raw.omissionCodes) ||
      raw.omissionCodes.length === 0 || raw.omissionCodes.length > LEGACY_WHITELIST.length ||
      new Set(raw.omissionCodes).size !== raw.omissionCodes.length ||
      !raw.omissionCodes.every(code => LEGACY_WHITELIST.includes(code as string)))) return false
  if (raw.status === 'available') return raw.value !== undefined && raw.quality !== 'unavailable' && raw.source.length > 0
  if (raw.status === 'partial') return raw.value !== undefined && raw.quality !== 'unavailable' && typeof raw.omissionReason === 'string' && raw.source.length > 0
  return raw.quality === 'unavailable'
}

const SECTIONS = ['user', 'assistant', 'tools', 'skills', 'mcps', 'hooks', 'usage', 'files', 'diff', 'dangerousOperations', 'errors']

function legacyAccepts(record: Record<string, unknown>): boolean {
  return SECTIONS.every(section => legacyIsEvidence(record[section]))
}

const availableEmpty = () => ({ status: 'available', quality: 'exact', source: ['fixture'], value: [] })

function baseRecord(): Record<string, unknown> {
  return {
    schemaVersion: 1,
    recordKind: 'agent_turn',
    sequence: 1,
    recordId: 'a'.repeat(32),
    recorderVersion: '0.2.96',
    workspace: { id: 'fixture', root: '/repo' },
    provider: { id: 'codex' },
    sessionId: 'session-1',
    generation: 1,
    turnIndex: 1,
    startedAt: '2026-12-01T00:00:00.000Z',
    completedAt: '2026-12-01T00:00:01.000Z',
    durationMs: 1000,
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

const snapshot = (extra: Record<string, unknown> = {}) => ({
  version: 1, status: 'captured', files: [], repoRoot: '/repo', beforeAt: '2026-12-01T00:00:00.000Z',
  afterAt: '2026-12-01T00:00:01.000Z', captureMs: 1, cleanup: 'ok', ...extra
})

describe('reasonCodes alongside a frozen omissionCodes', () => {
  it('partial diff: omissionCodes absent, reasonCodes only has new codes', () => {
    const record = baseRecord()
    record.diff = partial([snapshot()], ['git'], 'one repository was left out of the workspace', 'exact', ['outside_workspace_write'])
    expect((record.diff as { omissionCodes?: string[] }).omissionCodes).toBeUndefined()
    expect((record.diff as { reasonCodes?: string[] }).reasonCodes).toEqual(['outside_workspace_write'])
    expect(isAgentTurnRecord(record)).toBe(true)
    expect(legacyAccepts(record)).toBe(true)
  })

  it('unavailable diff: omissionCodes absent, reasonCodes only has new codes', () => {
    const record = baseRecord()
    record.diff = unavailable('workspace is not a Git repository', ['git'], ['not_git'])
    expect((record.diff as { omissionCodes?: string[] }).omissionCodes).toBeUndefined()
    expect((record.diff as { reasonCodes?: string[] }).reasonCodes).toEqual(['not_git'])
    expect(isAgentTurnRecord(record)).toBe(true)
    expect(legacyAccepts(record)).toBe(true)
  })

  it('old and new codes together: reasonCodes holds the full set, omissionCodes only the legacy subset', () => {
    const record = baseRecord()
    record.diff = partial([snapshot()], ['git'], 'mixed causes', 'exact', ['baseline_after_turn_start', 'outside_workspace_write', 'diff_exclude'])
    expect((record.diff as { omissionCodes?: string[] }).omissionCodes).toEqual(['baseline_after_turn_start', 'diff_exclude'])
    expect((record.diff as { reasonCodes?: string[] }).reasonCodes).toEqual(['baseline_after_turn_start', 'outside_workspace_write', 'diff_exclude'])
    expect(isAgentTurnRecord(record)).toBe(true)
    expect(legacyAccepts(record)).toBe(true)
  })

  it('unavailable usage: usage.omissionCodes never appears, usage.reasonCodes carries the usage code', () => {
    for (const code of USAGE_REASON_CODES) {
      const record = baseRecord()
      record.usage = unavailable('usage was not available', ['provider_transcript'], [code])
      expect((record.usage as { omissionCodes?: string[] }).omissionCodes).toBeUndefined()
      expect((record.usage as { reasonCodes?: string[] }).reasonCodes).toEqual([code])
      expect(isAgentTurnRecord(record)).toBe(true)
      expect(legacyAccepts(record)).toBe(true)
    }
  })

  it('not_sampled repository location stays readable by the legacy rules', () => {
    const record = baseRecord()
    record.diff = {
      status: 'available', quality: 'exact', source: ['git'],
      value: [snapshot({ repositoryLocation: NOT_SAMPLED_REPOSITORY_LOCATION })]
    }
    expect(isAgentTurnRecord(record)).toBe(true)
    expect(legacyAccepts(record)).toBe(true)
  })

  it('the legacy fixture rejects the old shape this change replaces, so the fixture can tell the difference', () => {
    const record = baseRecord()
    record.diff = { status: 'unavailable', quality: 'unavailable', source: ['git'], omissionReason: 'x', omissionCodes: ['not_git'] }
    record.usage = { status: 'unavailable', quality: 'unavailable', source: ['x'], omissionReason: 'x', omissionCodes: ['usage_unavailable'] }
    expect(isAgentTurnRecord(record)).toBe(true)
    expect(legacyAccepts(record)).toBe(false)
  })

  it('new readers take reasonCodes first and fall back to omissionCodes only when it is absent', () => {
    expect(evidenceReasonCodes({ reasonCodes: ['not_git'], omissionCodes: ['snapshot_unavailable'] })).toEqual(['not_git'])
    expect(evidenceReasonCodes({ omissionCodes: ['snapshot_unavailable'] })).toEqual(['snapshot_unavailable'])
    expect(evidenceReasonCodes({})).toEqual([])
  })
})

describe('reasonCodes read limit', () => {
  it('a diff carrying all twenty diff codes passes its own validation; omissionCodes holds only the legacy eleven', () => {
    expect(DIFF_REASON_CODES).toHaveLength(20)
    const record = baseRecord()
    record.diff = partial([snapshot()], ['git'], 'every diff cause at once', 'exact', [...DIFF_REASON_CODES])
    const diff = record.diff as { omissionCodes?: string[]; reasonCodes?: string[] }
    expect(diff.reasonCodes).toEqual([...DIFF_REASON_CODES])
    expect(diff.omissionCodes).toEqual(LEGACY_WHITELIST)
    expect(isAgentTurnRecord(record)).toBe(true)
    expect(legacyAccepts(record)).toBe(true)
  })

  it('omissionCodes keeps its limit of 16 while reasonCodes accepts up to 32 and no more', () => {
    expect(OMISSION_CODES_READ_LIMIT).toBe(16)
    const withCodes = (field: string, count: number) => {
      const record = baseRecord()
      record.diff = { status: 'unavailable', quality: 'unavailable', source: ['x'], omissionReason: 'x', [field]: Array.from({ length: count }, (_, i) => `code_${i}`) }
      return record
    }
    expect(isAgentTurnRecord(withCodes('omissionCodes', 16))).toBe(true)
    expect(isAgentTurnRecord(withCodes('omissionCodes', 17))).toBe(false)
    expect(isAgentTurnRecord(withCodes('reasonCodes', REASON_CODES_READ_LIMIT))).toBe(true)
    expect(isAgentTurnRecord(withCodes('reasonCodes', REASON_CODES_READ_LIMIT + 1))).toBe(false)
  })
})

describe('writable code guard', () => {
  it('the reason code vocabulary fits under the reasonCodes read limit with headroom', () => {
    expect(REASON_CODES.length).toBeLessThanOrEqual(REASON_CODES_READ_LIMIT)
    expect(REASON_CODES_READ_LIMIT).toBeGreaterThan(REASON_CODES.length)
    expect(DIFF_REASON_CODES.length).toBeLessThanOrEqual(REASON_CODES_READ_LIMIT)
  })

  it('omissionCodes stays frozen to the legacy eleven', () => {
    expect([...LEGACY_DIFF_OMISSION_CODES]).toEqual(LEGACY_WHITELIST)
    expect([...WRITABLE_OMISSION_CODES]).toEqual(LEGACY_WHITELIST)
  })

  it('every reason code is on the reasonCodes writable list, and adding one forces this list to be updated', () => {
    expect([...REASON_CODES].sort()).toEqual([...KNOWN_REASON_CODES].sort())
    expect([...WRITABLE_REASON_CODES].sort()).toEqual([...KNOWN_REASON_CODES].sort())
    expect(new Set(REASON_CODES).size).toBe(REASON_CODES.length)
    expect([...DIFF_REASON_CODES, ...USAGE_REASON_CODES, ...SEAL_REASON_CODES].sort()).toEqual([...KNOWN_REASON_CODES].sort())
  })

  it('no combination of reason codes can push a code outside the legacy eleven into omissionCodes', () => {
    for (const code of REASON_CODES) {
      const fields = evidenceCodeFields([code])
      expect(fields.reasonCodes).toEqual([code])
      for (const omission of fields.omissionCodes ?? []) expect(LEGACY_WHITELIST).toContain(omission)
      expect(Boolean(fields.omissionCodes)).toBe(LEGACY_WHITELIST.includes(code))
    }
    const all = evidenceCodeFields([...REASON_CODES])
    expect(all.omissionCodes).toEqual(LEGACY_WHITELIST)
    expect(all.reasonCodes).toEqual([...REASON_CODES])
  })

  it('the commit guards flag anything outside either list', () => {
    const record = baseRecord()
    record.usage = { status: 'unavailable', quality: 'unavailable', source: ['x'], omissionReason: 'x', omissionCodes: ['usage_unavailable'], reasonCodes: ['usage_unavailable'] }
    record.diff = { status: 'unavailable', quality: 'unavailable', source: ['x'], omissionReason: 'x', reasonCodes: ['brand_new_code'] }
    expect(unwritableOmissionCodes(record)).toEqual(['usage_unavailable'])
    expect(unwritableReasonCodes(record)).toEqual(['brand_new_code'])
  })
})
