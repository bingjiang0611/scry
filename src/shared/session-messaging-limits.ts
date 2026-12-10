/**
 * The single source of truth for every session-messaging ceiling. A caller counts per
 * `SessionMessageLimitKind` on each trigger and reports the count that is observable; nothing
 * else in the messaging path may declare its own number.
 */
export const SESSION_MESSAGING_LIMITS = {
  maxHop: 3,
  perPairPerMinute: 6,
  perCallerRun: 20,
  queuedPerTarget: 3,
  perWorkspacePerTenMinutes: 60
} as const

/** The windows the rate ceilings are measured over. Kept next to their limits so they move together. */
export const SESSION_MESSAGING_LIMIT_WINDOWS_MS = {
  perPair: 60_000,
  perWorkspace: 600_000
} as const

export type SessionMessageLimitKind =
  | 'max_hop'
  | 'per_pair_per_minute'
  | 'per_caller_run'
  | 'queued_per_target'
  | 'per_workspace_per_ten_minutes'

/** Which ceiling rejected the message, so the readable reason and the audit row name the same kind. */
export const SESSION_MESSAGING_LIMIT_VALUES: Readonly<Record<SessionMessageLimitKind, number>> = {
  max_hop: SESSION_MESSAGING_LIMITS.maxHop,
  per_pair_per_minute: SESSION_MESSAGING_LIMITS.perPairPerMinute,
  per_caller_run: SESSION_MESSAGING_LIMITS.perCallerRun,
  queued_per_target: SESSION_MESSAGING_LIMITS.queuedPerTarget,
  per_workspace_per_ten_minutes: SESSION_MESSAGING_LIMITS.perWorkspacePerTenMinutes
}

export interface SessionMessageLimitCount {
  kind: SessionMessageLimitKind
  limit: number
  observed: number
  windowMs: number | null
}
