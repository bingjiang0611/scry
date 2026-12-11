export const SESSION_MESSAGING_LIMITS = {
  maxHop: 3,
  perPairPerMinute: 6,
  perCallerRun: 20,
  queuedPerTarget: 3,
  perWorkspacePerTenMinutes: 60
} as const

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
