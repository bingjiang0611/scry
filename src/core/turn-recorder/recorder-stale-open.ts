import { lstat } from 'node:fs/promises'
import { join } from 'node:path'
import type { AgentTurnRecord, KnownTurnEndCause, KnownTurnEndReason } from '../../shared/turn-record.js'
import type { TranscriptRead } from './recorder-contracts.js'
import { hostProcessState } from './host-process.js'
import { openTurnQuiet, STALE_OPEN_TURN_QUIET_MS, type RecorderOpenTurnState } from './runtime-state.js'

const FINISHED_STOP_REASONS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'complete', 'completed', 'stop'])

export const TEST_AUTO_SEAL_MODE_ENV = 'SCRY_RECORDER_TEST_MODE'
export const TEST_AUTO_SEAL_QUIET_MS_ENV = 'SCRY_RECORDER_TEST_AUTO_SEAL_QUIET_MS'
export const TEST_AUTO_SEAL_MARKER = '.scry-test-auto-seal-override'
export const MIN_TEST_AUTO_SEAL_QUIET_MS = 500

export function hasReliableHostChain(open: RecorderOpenTurnState): boolean {
  return Array.isArray(open.host) &&
    open.host.length > 0 &&
    (open.hostSource === 'explicit' || open.hostSource === 'provider-truncated')
}

export async function resolveAutoSealQuietThreshold(
  dataRoot: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<{ quietMs: number; testOverride: boolean }> {
  if (env[TEST_AUTO_SEAL_MODE_ENV]?.trim() !== '1') {
    return { quietMs: STALE_OPEN_TURN_QUIET_MS, testOverride: false }
  }
  const raw = env[TEST_AUTO_SEAL_QUIET_MS_ENV]?.trim()
  if (!raw || !/^\d+$/.test(raw)) {
    return { quietMs: STALE_OPEN_TURN_QUIET_MS, testOverride: false }
  }
  const parsed = Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < MIN_TEST_AUTO_SEAL_QUIET_MS || parsed > STALE_OPEN_TURN_QUIET_MS) {
    return { quietMs: STALE_OPEN_TURN_QUIET_MS, testOverride: false }
  }
  const marker = await lstat(join(dataRoot, TEST_AUTO_SEAL_MARKER)).catch(() => null)
  if (!marker || !marker.isFile()) {
    return { quietMs: STALE_OPEN_TURN_QUIET_MS, testOverride: false }
  }
  return { quietMs: parsed, testOverride: true }
}

export interface StaleOpenTurnVerdict {
  status: Extract<AgentTurnRecord['status'], 'completed' | 'interrupted'>
  at: string
  endReason: KnownTurnEndReason
  endCause?: KnownTurnEndCause
  reason: string
}

export async function staleOpenTurnVerdict(args: {
  root: string
  open: RecorderOpenTurnState
  transcript?: TranscriptRead
  expireOpen: boolean
  autoSealDeadHost?: boolean
  now?: number
  quietMs?: number
  testQuietOverride?: boolean
}): Promise<StaleOpenTurnVerdict | undefined> {
  const { open, transcript } = args
  const now = args.now ?? Date.now()
  const threshold = args.quietMs ?? STALE_OPEN_TURN_QUIET_MS
  if (open.managedByScry) return undefined
  if ((transcript?.pendingBackgroundTasks?.length ?? 0) > 0) return undefined
  const at = new Date(now).toISOString()
  const quiet = await openTurnQuiet(args.root, open, now)
  const silentFor = Number.isFinite(quiet.quietMs)
    ? (args.testQuietOverride ? `${Math.round(quiet.quietMs)}ms` : `${Math.round(quiet.quietMs / 60_000)} minutes`)
    : 'an unknown time'
  const overrideNote = args.testQuietOverride
    ? ` (test quiet threshold override ${threshold}ms; not production 30-minute threshold)`
    : ''
  const replyFinished = !!transcript?.stopReason && FINISHED_STOP_REASONS.has(transcript.stopReason) &&
    transcript.complete !== false && transcript.identityMatched !== false
  if (open.sessionEndedAt) {
    return {
      status: replyFinished || open.terminalFallbackStatus === 'completed' ? 'completed' : 'interrupted',
      at,
      endReason: 'session_end',
      reason: `the Provider session ended while this turn was still open (SessionEnd at ${open.sessionEndedAt}), so recovery published the lifecycle evidence it had`
    }
  }
  if (!Number.isFinite(quiet.quietMs) || quiet.quietMs < threshold) return undefined
  if (replyFinished) {
    return {
      status: 'completed',
      at,
      endReason: 'expired',
      reason: `no terminal event was observed; the Provider's last reply finished (stop_reason=${transcript!.stopReason}) and the session wrote nothing for ${silentFor}, so the turn was closed on its own transcript${overrideNote}`
    }
  }
  if (args.expireOpen) {
    if (await hostProcessState(open.host) !== 'gone') return undefined
    return {
      status: 'interrupted',
      at,
      endReason: 'expired',
      reason: `no terminal event was observed and every process that hosted this turn at start is gone (recorded pids ${open.host!.map((process) => process.pid).join(', ')}); recovery force-closed the turn after ${silentFor} of silence${overrideNote}`
    }
  }
  if (args.autoSealDeadHost && hasReliableHostChain(open)) {
    if (await hostProcessState(open.host) !== 'gone') return undefined
    return {
      status: 'interrupted',
      at,
      endReason: 'expired',
      endCause: 'host_exited',
      reason: `no terminal event was observed and every process that hosted this turn at start has exited (recorded pids ${open.host!.map((process) => process.pid).join(', ')}); recovery auto-closed the turn after ${silentFor} of silence${overrideNote}`
    }
  }
  return undefined
}
