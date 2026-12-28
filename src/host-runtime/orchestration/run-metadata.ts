import { MODEL_VALUE_MAX_CHARS } from '../../shared/runtime-input'
import { DELEGATION_WAKE_REF_LIMIT, type RunSelectionMetadata } from './types'

/** Command ids the host generates for managed delegation wakes. */
export const DELEGATION_WAKE_COMMAND_PREFIX = 'agent-wake:delegation:'

export function isProjectFollowup(commandId: string | null | undefined): boolean {
  return !!commandId && /^project-followup:[a-f0-9]{64}$/.test(commandId)
}

const EFFORT_MAX_CHARS = 64
const WAKE_REF_MAX_CHARS = 512

function optionalBoundedString(value: unknown, max: number): { ok: true; value?: string } | { ok: false } {
  if (value === undefined) return { ok: true }
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return { ok: false }
  return { ok: true, value }
}

/**
 * Validates the model/effort fields a launch structure can carry. Returns `undefined` when none are
 * present, `null` when any present field is malformed.
 */
export function normalizeRunSelection(input: {
  modelId?: unknown
  modelProviderId?: unknown
  effort?: unknown
}): RunSelectionMetadata | null | undefined {
  if (input.modelId === undefined && input.modelProviderId === undefined && input.effort === undefined) return undefined
  const modelId = optionalBoundedString(input.modelId, MODEL_VALUE_MAX_CHARS)
  const modelProviderId = optionalBoundedString(input.modelProviderId, MODEL_VALUE_MAX_CHARS)
  const effort = optionalBoundedString(input.effort, EFFORT_MAX_CHARS)
  if (!modelId.ok || !modelProviderId.ok || !effort.ok) return null
  return {
    ...(modelId.value ? { modelId: modelId.value } : {}),
    ...(modelProviderId.value ? { modelProviderId: modelProviderId.value } : {}),
    ...(effort.value ? { effort: effort.value } : {})
  }
}

function isWakeRefKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > WAKE_REF_MAX_CHARS || /\s/.test(value)) return false
  const colon = value.indexOf(':')
  const at = value.lastIndexOf('@')
  if (colon <= 0 || at <= colon + 1 || at === value.length - 1) return false
  const kind = value.slice(0, colon)
  return kind === 'result' || kind === 'question' || kind === 'message'
}

/**
 * Validates the structural ref list of a managed delegation wake. Returns `null` for anything that
 * is not a bounded list of well-formed, unique ref keys.
 */
export function normalizeDelegationWakeRefs(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > DELEGATION_WAKE_REF_LIMIT) return null
  const seen = new Set<string>()
  const refs: string[] = []
  for (const item of value) {
    if (!isWakeRefKey(item) || seen.has(item)) return null
    seen.add(item)
    refs.push(item)
  }
  return refs
}

/** Only host-written delegation wake commands may carry structural refs. */
export function isManagedDelegationWake(actor: string, commandId: string): boolean {
  return actor === 'system' && commandId.startsWith(DELEGATION_WAKE_COMMAND_PREFIX)
}

/** The local queue reads raw SQLite columns. Subscriptions use the decoded run projection. */
export function isDelegationNotice(row: {
  origin?: string | null
  scope: string
  ownerActor: string
  intentCommandId?: string | null
  delegationRefs?: string | string[] | null
}): boolean {
  const refs = row.delegationRefs
  if (row.origin !== 'agent' || row.scope !== 'system' || !refs ||
      !isManagedDelegationWake(row.ownerActor, row.intentCommandId ?? '')) return false
  try { return normalizeDelegationWakeRefs(typeof refs === 'string' ? JSON.parse(refs) : refs) !== null }
  catch { return false }
}
