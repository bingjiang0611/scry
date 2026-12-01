import { WRITABLE_OMISSION_CODES, type AgentTurnRecord, type Evidence, type EvidenceQuality, type OmissionCode, type ReasonCode } from './turn-record-contracts.js'

export { validateAgentTurnRecord, isAgentTurnRecord, unwritableTerminationFields } from './turn-record-validate.js'
export { unwritableOmissionCodes, unwritableReasonCodes } from './turn-evidence-validation.js'
export {
  canonicalCostUsd,
  LEGACY_DIFF_OMISSION_CODES,
  DIFF_OMISSION_CODES,
  DIFF_REASON_CODES,
  USAGE_OMISSION_CODES,
  USAGE_REASON_CODES,
  REASON_CODES,
  OMISSION_CODES,
  WRITABLE_OMISSION_CODES,
  WRITABLE_REASON_CODES,
  OMISSION_CODES_READ_LIMIT,
  REASON_CODES_READ_LIMIT,
  WRITABLE_TURN_END_REASONS,
  WRITABLE_TURN_END_CAUSES
} from './turn-record-contracts.js'
export type {
  LegacyDiffOmissionCode,
  DiffOmissionCode,
  UsageOmissionCode,
  ReasonCode,
  OmissionCode,
  EvidenceQuality,
  EvidenceStatus,
  Evidence,
  TurnCallStatus,
  TurnCall,
  TurnHookCall,
  TurnUsage,
  TurnModelTimingMethod,
  TurnModelCallTiming,
  TurnModelTimingLane,
  TurnModelTiming,
  TurnModelSegment,
  TurnTranscriptSource,
  TurnFile,
  TurnDiffSnapshotRecord,
  TurnDanger,
  TurnError,
  TurnCompaction,
  TurnSteerEvidence,
  TurnEvidence,
  TurnRepositoryDiscovery,
  AgentTurnRecord,
  TurnModelStatus,
  TurnModelSource,
  TurnRoleStatus,
  TurnRole,
  KnownTurnEndReason,
  TurnEndReason,
  KnownTurnEndCause,
  TurnEndCause,
  TurnCompletedAtSource,
  TurnTermination,
  TurnRecordValidationIssue,
  TurnRecordValidationResult
} from './turn-record-contracts.js'

export const REQUIRED_EVIDENCE_SECTIONS = [
  'user', 'assistant', 'tools', 'skills', 'mcps', 'hooks', 'usage', 'files', 'diff',
  'dangerousOperations', 'errors'
] as const

export const OPTIONAL_EVIDENCE_SECTIONS = ['interventions', 'compactions', 'modelSegments', 'modelTiming', 'transcript', 'termination'] as const

export function evidenceStatusMap(record: AgentTurnRecord): Record<string, string> {
  const summary: Record<string, string> = {}
  for (const section of [...REQUIRED_EVIDENCE_SECTIONS, ...OPTIONAL_EVIDENCE_SECTIONS]) {
    const evidence = record[section] as Evidence<unknown> | undefined
    summary[section] = evidence ? `${evidence.status}/${evidence.quality}` : 'unavailable/unavailable'
  }
  return summary
}

export function available<T>(value: T, source: string[], quality: EvidenceQuality = 'exact'): Evidence<T> {
  return { status: 'available', quality, source, value }
}

export const USAGE_BASELINE_MISSING_REASON =
  "the provider reported cumulative usage but nothing proves the session counters before this turn, so this turn's usage is unknown"

export function evidenceCodeFields(
  codes: readonly ReasonCode[]
): Pick<Evidence<unknown>, 'omissionCodes' | 'reasonCodes'> {
  const reasonCodes = [...new Set(codes)]
  if (reasonCodes.length === 0) return {}
  const omissionCodes = reasonCodes.filter((code) =>
    (WRITABLE_OMISSION_CODES as readonly string[]).includes(code)
  )
  return {
    ...(omissionCodes.length > 0 ? { omissionCodes } : {}),
    reasonCodes
  }
}

export function evidenceReasonCodes<T>(
  evidence: Pick<Evidence<T>, 'reasonCodes' | 'omissionCodes'> | undefined
): OmissionCode[] {
  if (!evidence) return []
  return evidence.reasonCodes ?? evidence.omissionCodes ?? []
}

export function unavailable<T>(reason: string, source: string[] = [], codes: ReasonCode[] = []): Evidence<T> {
  return {
    status: 'unavailable',
    quality: 'unavailable',
    source,
    omissionReason: reason,
    ...evidenceCodeFields(codes)
  }
}

export function disabled<T>(reason: string): Evidence<T> {
  return { status: 'disabled', quality: 'unavailable', source: ['config'], omissionReason: reason }
}

export function partial<T>(
  value: T,
  source: string[],
  reason: string,
  quality: EvidenceQuality = 'inferred',
  codes: ReasonCode[] = []
): Evidence<T> {
  return {
    status: 'partial',
    quality,
    source,
    value,
    omissionReason: reason,
    ...evidenceCodeFields(codes)
  }
}
