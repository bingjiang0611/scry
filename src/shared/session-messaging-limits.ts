/**
 * P6 §6: every cross-session limit lives here once. The daemon enforces them, the tools report
 * them, and the UI reads the same numbers, so a test and a screen can never disagree.
 *
 * These are conservative values chosen by the maintainer (M8), not measured optimums: tighten them
 * by editing this file, and every reader follows.
 */
export const SESSION_MESSAGING_LIMITS = {
  /** Hop count of the message chain. A message the user starts is hop 0. */
  maxHop: 3,
  /** Messages per (caller session -> target session) pair inside one minute. */
  perPairPerMinute: 6,
  /** Messages one caller run may send in total. */
  perCallerRun: 20,
  /** Agent messages waiting in one target session's queue. */
  queuedPerTarget: 3,
  /** Messages one workspace may send in ten minutes. */
  perWorkspacePerTenMinutes: 60
} as const

export type SessionMessagingLimitKey = keyof typeof SESSION_MESSAGING_LIMITS

/** The rate-limit windows the counters use, so a lockout and its retry hint share one number. */
export const SESSION_MESSAGING_WINDOWS = {
  pairMs: 60_000,
  workspaceMs: 600_000
} as const
