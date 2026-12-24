import type Database from 'better-sqlite3'
import { createHash } from 'node:crypto'

/**
 * Persistent claim election for fleet schedules. Every machine has its own SQLite database and plan
 * snapshot; the plan is the only membership authority (`claim.*` RPCs never carry voters).
 *
 * - `available` elects the smallest connected member as a deterministic primary, requires every
 *   connected member to confirm, allows a lone machine, and reports `partitionRisk` explicitly.
 * - `strict` requires a majority of the fixed voter snapshot forever; offline members shrink votes,
 *   never the threshold. There is no lease or timeout-based reassignment.
 * - Votes persist one row per `(occurrence, voter)`; switching target needs an authenticated release
 *   from the previous executor while it is still `prepared`. Once `beginStart` commits (`starting`),
 *   the occurrence is possibly started and is never re-dispatched (`unknown`/`already_started`).
 * - `now()` is recorded for diagnostics only; correctness never compares clocks.
 */
export type FleetClaimMode = 'available' | 'strict'
export type FleetClaimPhase = 'idle' | 'prepared' | 'starting' | 'started' | 'unknown' | 'cancelled' | 'completed'

export interface FleetPeer {
  id: string
  label: string
  online: boolean
}

/** Injected by the caller. `peerId` and `request` are authenticated by the pairing layer. */
export interface FleetClaimTransport {
  localId: string
  peers(): readonly FleetPeer[]
  call(peerId: string, request: unknown): Promise<unknown>
}

/** Authoritative membership comes from the local plan; RPC payloads never supply voters. */
export interface FleetOccurrencePlan {
  occurrenceId: string
  mode?: FleetClaimMode
  voterIds: readonly string[]
}

export interface FleetClaimOptions {
  db: Database.Database
  transport: FleetClaimTransport
  now?: () => number
  /** Upper bound for waiting on one peer RPC. Only aborts the wait; it never expires ownership. */
  callTimeoutMs?: number
}

export interface FleetClaimBallot {
  occurrenceId: string
  term: number
  executorId: string
  voterIds: string[]
  committedAt: number
}

export interface FleetClaimVote {
  occurrenceId: string
  voterId: string
  term: number
  executorId: string
  votedAt: number
}

export interface FleetClaimRelease {
  occurrenceId: string
  executorId: string
  term: number
  releasedAt: number
}

export interface FleetClaimQuorum {
  mode: FleetClaimMode
  required: number
  received: number
  voterIds: string[]
  reachableVoterIds: string[]
}

export interface FleetClaimState {
  occurrenceId: string
  mode: FleetClaimMode
  term: number
  phase: FleetClaimPhase
  executorId: string | null
  commitTerm: number | null
  startedAt: number | null
  runRef: string | null
  updatedAt: number
}

export type FleetClaimDecision =
  | {
      status: 'execute'
      occurrenceId: string
      mode: FleetClaimMode
      term: number
      executorId: string
      local: true
      assurance: 'quorum' | 'confirmed' | 'single' | 'prepared'
      partitionRisk: boolean
      quorum: FleetClaimQuorum
    }
  | {
      status: 'delegated'
      occurrenceId: string
      mode: FleetClaimMode
      term: number
      executorId: string
      local: false
      partitionRisk: boolean
    }
  | {
      status: 'pending'
      occurrenceId: string
      mode: FleetClaimMode
      term: number
      reason: string
      partitionRisk?: boolean
      quorum?: FleetClaimQuorum
    }
  | {
      status: 'already_started'
      occurrenceId: string
      mode: FleetClaimMode
      term: number
      executorId: string
      phase: 'starting' | 'started' | 'unknown' | 'completed'
    }
  | {
      status: 'unknown'
      occurrenceId: string
      mode: FleetClaimMode
      term: number
      executorId: string | null
      phase: FleetClaimPhase
      reason: string
    }

export type FleetClaimStartResult =
  | { status: 'authorized'; occurrenceId: string; term: number; executorId: string; startedAt: number }
  | {
      status: 'already_started'
      occurrenceId: string
      phase: 'starting' | 'started' | 'unknown' | 'completed'
      term: number
      executorId: string
    }
  | {
      status: 'not_authorized'
      occurrenceId: string
      reason: 'not_prepared' | 'not_executor' | 'no_ballot' | 'released' | 'missing_plan'
      phase: FleetClaimPhase
      term: number
      executorId: string | null
    }

export interface FleetClaimStatusView {
  state: FleetClaimState
  plan: { occurrenceId: string; mode: FleetClaimMode; voterIds: string[]; fingerprint: string } | null
  vote: FleetClaimVote | null
  releases: FleetClaimRelease[]
  ballot: FleetClaimBallot | null
}

export type FleetClaimErrorCode =
  | 'invalid_plan'
  | 'plan_mismatch'
  | 'invalid_request'
  | 'not_member'
  | 'unknown_occurrence'
  | 'corrupted_plan'
  | 'corrupted_state'

export class FleetClaimError extends Error {
  readonly code: FleetClaimErrorCode
  constructor(code: FleetClaimErrorCode, message?: string) {
    super(message ?? code)
    this.name = 'FleetClaimError'
    this.code = code
  }
}

interface PlanRow {
  occurrence_id: string
  mode: string
  voter_ids: string
  fingerprint: string
  created_at: number
  updated_at: number
}

interface StateRow {
  occurrence_id: string
  term: number
  phase: string
  executor_id: string | null
  commit_term: number | null
  started_at: number | null
  run_ref: string | null
  updated_at: number
}

interface VoteRow {
  occurrence_id: string
  voter_id: string
  term: number
  executor_id: string
  voted_at: number
}

interface ReleaseRow {
  occurrence_id: string
  executor_id: string
  term: number
  released_at: number
}

interface BallotRow {
  occurrence_id: string
  term: number
  executor_id: string
  voter_ids: string
  committed_at: number
}

const DDL = [
  `CREATE TABLE IF NOT EXISTS fleet_claim_plan (
     occurrence_id TEXT PRIMARY KEY,
     mode TEXT NOT NULL,
     voter_ids TEXT NOT NULL,
     fingerprint TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS fleet_claim_state (
     occurrence_id TEXT PRIMARY KEY,
     term INTEGER NOT NULL DEFAULT 0,
     phase TEXT NOT NULL DEFAULT 'idle',
     executor_id TEXT,
     commit_term INTEGER,
     started_at INTEGER,
     run_ref TEXT,
     updated_at INTEGER NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS fleet_claim_vote (
     occurrence_id TEXT NOT NULL,
     voter_id TEXT NOT NULL,
     term INTEGER NOT NULL,
     executor_id TEXT NOT NULL,
     voted_at INTEGER NOT NULL,
     PRIMARY KEY (occurrence_id, voter_id)
   )`,
  `CREATE TABLE IF NOT EXISTS fleet_claim_release (
     occurrence_id TEXT NOT NULL,
     executor_id TEXT NOT NULL,
     term INTEGER NOT NULL,
     released_at INTEGER NOT NULL,
     PRIMARY KEY (occurrence_id, executor_id)
   )`,
  `CREATE TABLE IF NOT EXISTS fleet_claim_ballot (
     occurrence_id TEXT NOT NULL,
     term INTEGER NOT NULL,
     executor_id TEXT NOT NULL,
     voter_ids TEXT NOT NULL,
     committed_at INTEGER NOT NULL,
     PRIMARY KEY (occurrence_id, term)
   )`
] as const

const MODES = new Set<string>(['available', 'strict'])
const PHASES = new Set<string>(['idle', 'prepared', 'starting', 'started', 'unknown', 'cancelled', 'completed'])

export function ensureFleetClaimSchema(db: Database.Database): void {
  for (const statement of DDL) db.exec(statement)
}

function withTransaction<T>(db: Database.Database, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* retain the original error */ }
    throw error
  }
}

function planFingerprint(mode: FleetClaimMode, voterIds: readonly string[]): string {
  return createHash('sha256').update(JSON.stringify([mode, voterIds])).digest('hex')
}

function normalizePlan(input: FleetOccurrencePlan): { occurrenceId: string; mode: FleetClaimMode; voterIds: string[]; fingerprint: string } {
  if (!input || typeof input !== 'object') throw new FleetClaimError('invalid_plan')
  const occurrenceId = typeof input.occurrenceId === 'string' ? input.occurrenceId.trim() : ''
  if (!occurrenceId) throw new FleetClaimError('invalid_plan')
  const mode = input.mode ?? 'available'
  if (!MODES.has(mode)) throw new FleetClaimError('invalid_plan')
  if (!Array.isArray(input.voterIds) || input.voterIds.length === 0) throw new FleetClaimError('invalid_plan')
  const seen = new Set<string>()
  for (const id of input.voterIds) {
    if (typeof id !== 'string' || !id || id.trim() !== id) throw new FleetClaimError('invalid_plan')
    if (seen.has(id)) throw new FleetClaimError('invalid_plan')
    seen.add(id)
  }
  const voterIds = [...seen].sort()
  return { occurrenceId, mode, voterIds, fingerprint: planFingerprint(mode, voterIds) }
}

function parseStoredPlan(row: PlanRow): { occurrenceId: string; mode: FleetClaimMode; voterIds: string[]; fingerprint: string; createdAt: number; updatedAt: number } {
  let parsed: unknown
  try { parsed = JSON.parse(row.voter_ids) } catch { throw new FleetClaimError('corrupted_plan') }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    parsed.some(id => typeof id !== 'string' || !id || id.trim() !== id) ||
    new Set(parsed).size !== parsed.length
  ) {
    throw new FleetClaimError('corrupted_plan')
  }
  const voterIds = [...(parsed as string[])].sort()
  const mode = row.mode
  if (!MODES.has(mode)) throw new FleetClaimError('corrupted_plan')
  const expected = planFingerprint(mode as FleetClaimMode, voterIds)
  if (expected !== row.fingerprint) throw new FleetClaimError('corrupted_plan')
  return {
    occurrenceId: row.occurrence_id,
    mode: mode as FleetClaimMode,
    voterIds,
    fingerprint: row.fingerprint,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

function parsePhase(value: string): FleetClaimPhase {
  if (!PHASES.has(value)) throw new FleetClaimError('corrupted_state', 'corrupted_state_record')
  return value as FleetClaimPhase
}

function toState(row: StateRow, mode: FleetClaimMode): FleetClaimState {
  return {
    occurrenceId: row.occurrence_id,
    mode,
    term: row.term,
    phase: parsePhase(row.phase),
    executorId: row.executor_id,
    commitTerm: row.commit_term,
    startedAt: row.started_at,
    runRef: row.run_ref,
    updatedAt: row.updated_at
  }
}

function positiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

type StoredPlan = ReturnType<typeof parseStoredPlan>

function readPlanRow(db: Database.Database, occurrenceId: string): PlanRow | undefined {
  return db.prepare('SELECT * FROM fleet_claim_plan WHERE occurrence_id = ?').get(occurrenceId) as PlanRow | undefined
}

function readStateRow(db: Database.Database, occurrenceId: string): StateRow | undefined {
  return db.prepare('SELECT * FROM fleet_claim_state WHERE occurrence_id = ?').get(occurrenceId) as StateRow | undefined
}

function readState(db: Database.Database, plan: StoredPlan): FleetClaimState {
  const row = readStateRow(db, plan.occurrenceId)
  if (!row) throw new FleetClaimError('corrupted_state', 'missing_state')
  const state = toState(row, plan.mode)
  if (!Number.isSafeInteger(state.term) || state.term < 0) throw new FleetClaimError('corrupted_state', 'invalid_term')
  if (state.commitTerm !== null && (!Number.isSafeInteger(state.commitTerm) || state.commitTerm < 0)) {
    throw new FleetClaimError('corrupted_state', 'invalid_commit_term')
  }
  if (state.executorId !== null && typeof state.executorId !== 'string') {
    throw new FleetClaimError('corrupted_state', 'invalid_executor')
  }
  return state
}

function assertVoteRow(row: VoteRow): void {
  if (
    typeof row.voter_id !== 'string' || !row.voter_id ||
    typeof row.executor_id !== 'string' || !row.executor_id ||
    !Number.isSafeInteger(row.term) || row.term <= 0
  ) {
    throw new FleetClaimError('corrupted_state', 'corrupted_vote')
  }
}

function readVoteRow(db: Database.Database, occurrenceId: string, voterId: string): VoteRow | undefined {
  const row = db.prepare('SELECT * FROM fleet_claim_vote WHERE occurrence_id = ? AND voter_id = ?')
    .get(occurrenceId, voterId) as VoteRow | undefined
  if (row) assertVoteRow(row)
  return row
}

function toVote(row: VoteRow): FleetClaimVote {
  return {
    occurrenceId: row.occurrence_id,
    voterId: row.voter_id,
    term: row.term,
    executorId: row.executor_id,
    votedAt: row.voted_at
  }
}

function readReleases(db: Database.Database, occurrenceId: string): FleetClaimRelease[] {
  const rows = db.prepare('SELECT * FROM fleet_claim_release WHERE occurrence_id = ? ORDER BY executor_id').all(occurrenceId) as ReleaseRow[]
  return rows.map(row => {
    if (
      typeof row.executor_id !== 'string' || !row.executor_id ||
      !Number.isSafeInteger(row.term) || row.term <= 0
    ) {
      throw new FleetClaimError('corrupted_state', 'corrupted_release')
    }
    return {
      occurrenceId: row.occurrence_id,
      executorId: row.executor_id,
      term: row.term,
      releasedAt: row.released_at
    }
  })
}

function readRelease(db: Database.Database, occurrenceId: string, executorId: string): FleetClaimRelease | undefined {
  return readReleases(db, occurrenceId).find(release => release.executorId === executorId)
}

function readBallotRow(db: Database.Database, occurrenceId: string, term: number): BallotRow | undefined {
  return db.prepare('SELECT * FROM fleet_claim_ballot WHERE occurrence_id = ? AND term = ?')
    .get(occurrenceId, term) as BallotRow | undefined
}

function toBallot(row: BallotRow): FleetClaimBallot {
  let voterIds: unknown
  try { voterIds = JSON.parse(row.voter_ids) } catch { throw new FleetClaimError('corrupted_state', 'invalid_ballot_voters') }
  if (
    typeof row.executor_id !== 'string' || !row.executor_id ||
    !Number.isSafeInteger(row.term) || row.term <= 0 ||
    !Array.isArray(voterIds) ||
    voterIds.some(id => typeof id !== 'string') ||
    new Set(voterIds).size !== voterIds.length
  ) {
    throw new FleetClaimError('corrupted_state', 'invalid_ballot_voters')
  }
  return {
    occurrenceId: row.occurrence_id,
    term: row.term,
    executorId: row.executor_id,
    voterIds: voterIds as string[],
    committedAt: row.committed_at
  }
}

function syncTerm(db: Database.Database, occurrenceId: string, term: number, now: number): void {
  db.prepare(
    `UPDATE fleet_claim_state
        SET term = CASE WHEN term < ? THEN ? ELSE term END, updated_at = ?
      WHERE occurrence_id = ?`
  ).run(term, term, now, occurrenceId)
}

function registerPlanRow(db: Database.Database, input: FleetOccurrencePlan, now: number): StoredPlan {
  const plan = normalizePlan(input)
  return withTransaction(db, () => {
    const existing = readPlanRow(db, plan.occurrenceId)
    if (existing) {
      const stored = parseStoredPlan(existing)
      if (stored.mode !== plan.mode || stored.fingerprint !== plan.fingerprint) {
        throw new FleetClaimError('plan_mismatch')
      }
      return stored
    }
    db.prepare(
      `INSERT INTO fleet_claim_plan (occurrence_id, mode, voter_ids, fingerprint, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(plan.occurrenceId, plan.mode, JSON.stringify(plan.voterIds), plan.fingerprint, now, now)
    db.prepare(
      `INSERT INTO fleet_claim_state (occurrence_id, term, phase, executor_id, commit_term, started_at, run_ref, updated_at)
       VALUES (?, 0, 'idle', NULL, NULL, NULL, NULL, ?)`
    ).run(plan.occurrenceId, now)
    return { ...plan, createdAt: now, updatedAt: now }
  })
}

interface VoteOutcome {
  status: 'voted' | 'rejected'
  reason?: string
  highestTerm?: number
  state: FleetClaimState
}

function castVote(
  db: Database.Database,
  plan: StoredPlan,
  voterId: string,
  input: { term: number; executorId: string },
  now: number
): VoteOutcome {
  if (!positiveSafeInt(input.term)) throw new FleetClaimError('invalid_request')
  if (!plan.voterIds.includes(voterId)) throw new FleetClaimError('not_member')
  return withTransaction(db, () => {
    const state = readState(db, plan)
    const reject = (reason: string, highestTerm?: number): VoteOutcome => ({
      status: 'rejected',
      reason,
      ...(highestTerm !== undefined ? { highestTerm } : {}),
      state
    })
    if (!plan.voterIds.includes(input.executorId)) return reject('executor_not_member')
    if (state.phase === 'starting' || state.phase === 'started' || state.phase === 'completed') return reject('started')
    if (state.phase === 'unknown') return reject('unknown_state')
    const existing = readVoteRow(db, plan.occurrenceId, voterId)
    const highestTerm = Math.max(state.term, existing?.term ?? 0)
    const targetRelease = readRelease(db, plan.occurrenceId, input.executorId)
    const duplicateSame = existing !== undefined && existing.term === input.term && existing.executor_id === input.executorId
    if (existing && existing.term > input.term) return reject('stale_term', existing.term)
    if (input.term < state.term) return reject('stale_term', state.term)
    if (duplicateSame && existing) {
      if (targetRelease) return reject(targetRelease.term === existing.term ? 'released' : 'executor_released')
      if (state.phase === 'prepared' && (state.executorId !== input.executorId || state.commitTerm !== input.term)) {
        return reject('prepared_conflict')
      }
      return { status: 'voted', state }
    }
    if (existing && existing.term === input.term) return reject('vote_conflict', highestTerm)
    if (state.phase === 'prepared') return reject('prepared_conflict')
    if (targetRelease) return reject('executor_released')
    if (existing && existing.executor_id !== input.executorId) {
      const priorRelease = readRelease(db, plan.occurrenceId, existing.executor_id)
      if (!priorRelease || priorRelease.term !== existing.term) return reject('revote_not_released', highestTerm)
    }
    db.prepare(
      `INSERT INTO fleet_claim_vote (occurrence_id, voter_id, term, executor_id, voted_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(occurrence_id, voter_id) DO UPDATE SET
         term = excluded.term, executor_id = excluded.executor_id, voted_at = excluded.voted_at`
    ).run(plan.occurrenceId, voterId, input.term, input.executorId, now)
    syncTerm(db, plan.occurrenceId, input.term, now)
    return { status: 'voted', state: readState(db, plan) }
  })
}

interface ReleaseOutcome {
  status: 'released' | 'rejected'
  reason?: string
  release?: FleetClaimRelease
  state: FleetClaimState
}

function applyRelease(
  db: Database.Database,
  plan: StoredPlan,
  voterId: string,
  input: { term: number; executorId: string },
  now: number
): ReleaseOutcome {
  if (!positiveSafeInt(input.term)) throw new FleetClaimError('invalid_request')
  return withTransaction(db, () => {
    const state = readState(db, plan)
    const reject = (reason: string): ReleaseOutcome => ({ status: 'rejected', reason, state })
    if (!plan.voterIds.includes(input.executorId)) return reject('executor_not_member')
    if (state.phase === 'starting' || state.phase === 'started' || state.phase === 'completed') return reject('started')
    if (state.phase === 'unknown') return reject('unknown_state')
    if (state.phase === 'prepared') return reject('prepared_conflict')
    const vote = readVoteRow(db, plan.occurrenceId, voterId)
    if (!vote || vote.executor_id !== input.executorId || vote.term !== input.term) return reject('release_not_applicable')
    const existingRelease = readRelease(db, plan.occurrenceId, input.executorId)
    if (existingRelease) {
      if (existingRelease.term !== input.term) return reject('release_mismatch')
      return { status: 'released', release: existingRelease, state }
    }
    db.prepare(
      'INSERT INTO fleet_claim_release (occurrence_id, executor_id, term, released_at) VALUES (?, ?, ?, ?)'
    ).run(plan.occurrenceId, input.executorId, input.term, now)
    return {
      status: 'released',
      release: { occurrenceId: plan.occurrenceId, executorId: input.executorId, term: input.term, releasedAt: now },
      state
    }
  })
}

function requiredVotes(plan: StoredPlan): number {
  return plan.mode === 'strict' ? Math.floor(plan.voterIds.length / 2) + 1 : 1
}

function validVoterSubset(plan: StoredPlan, voterIds: readonly string[]): boolean {
  if (!Array.isArray(voterIds)) return false
  const unique = new Set(voterIds)
  if (unique.size !== voterIds.length) return false
  return voterIds.every(id => typeof id === 'string' && plan.voterIds.includes(id))
}

function ballotSatisfies(plan: StoredPlan, ballot: FleetClaimBallot, executorId: string): boolean {
  if (ballot.executorId !== executorId) return false
  if (!validVoterSubset(plan, ballot.voterIds)) return false
  return ballot.voterIds.length >= requiredVotes(plan)
}

interface PrepareOutcome {
  status: 'prepared' | 'rejected'
  reason?: string
  state: FleetClaimState
  ballot?: FleetClaimBallot
}

function prepareLocal(
  db: Database.Database,
  plan: StoredPlan,
  localId: string,
  term: number,
  voterIds: readonly string[],
  now: number
): PrepareOutcome {
  if (!positiveSafeInt(term)) throw new FleetClaimError('invalid_request')
  return withTransaction(db, () => {
    const state = readState(db, plan)
    const reject = (reason: string): PrepareOutcome => ({ status: 'rejected', reason, state })
    if (!plan.voterIds.includes(localId) || !validVoterSubset(plan, voterIds) || !voterIds.includes(localId)) {
      return reject('incomplete_quorum')
    }
    if (voterIds.length < requiredVotes(plan)) return reject('incomplete_quorum')
    if (state.phase === 'starting' || state.phase === 'started' || state.phase === 'completed') return reject('started')
    if (state.phase === 'unknown') return reject('unknown_state')
    if (readRelease(db, plan.occurrenceId, localId)) return reject('released')
    if (term < state.term) return reject('stale_term')
    if (state.phase === 'prepared') {
      if (state.executorId !== localId || state.commitTerm !== term) return reject('prepared_conflict')
      const existingBallot = readBallotRow(db, plan.occurrenceId, term)
      if (!existingBallot) return reject('ballot_missing')
      const ballot = toBallot(existingBallot)
      if (!ballotSatisfies(plan, ballot, localId)) return reject('ballot_invalid')
      return { status: 'prepared', state, ballot }
    }
    if (state.phase !== 'idle') return reject('invalid_phase')
    const existingBallot = readBallotRow(db, plan.occurrenceId, term)
    if (existingBallot && existingBallot.executor_id !== localId) return reject('ballot_conflict')
    db.prepare(
      `UPDATE fleet_claim_state
          SET term = ?, phase = 'prepared', executor_id = ?, commit_term = ?, updated_at = ?
        WHERE occurrence_id = ? AND phase = 'idle'`
    ).run(term, localId, term, now, plan.occurrenceId)
    db.prepare(
      `INSERT INTO fleet_claim_ballot (occurrence_id, term, executor_id, voter_ids, committed_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(occurrence_id, term) DO UPDATE SET
         executor_id = excluded.executor_id, voter_ids = excluded.voter_ids, committed_at = excluded.committed_at`
    ).run(plan.occurrenceId, term, localId, JSON.stringify([...voterIds].sort()), now)
    const ballot = toBallot(readBallotRow(db, plan.occurrenceId, term)!)
    return { status: 'prepared', state: readState(db, plan), ballot }
  })
}

function beginStartTx(db: Database.Database, localId: string, occurrenceId: string, now: number): FleetClaimStartResult {
  const planRow = readPlanRow(db, occurrenceId)
  if (!planRow) {
    return { status: 'not_authorized', occurrenceId, reason: 'missing_plan', phase: 'idle', term: 0, executorId: null }
  }
  const plan = parseStoredPlan(planRow)
  const state = readState(db, plan)
  const terminal = state.phase === 'starting' || state.phase === 'started' || state.phase === 'unknown' || state.phase === 'completed'
  if (terminal) {
    return {
      status: 'already_started',
      occurrenceId,
      phase: state.phase as 'starting' | 'started' | 'unknown' | 'completed',
      term: state.commitTerm ?? state.term,
      executorId: state.executorId ?? localId
    }
  }
  if (state.phase !== 'prepared') {
    const reason = readRelease(db, occurrenceId, localId) ? 'released' : 'not_prepared'
    return { status: 'not_authorized', occurrenceId, reason, phase: state.phase, term: state.term, executorId: state.executorId }
  }
  if (readRelease(db, occurrenceId, localId)) {
    return { status: 'not_authorized', occurrenceId, reason: 'released', phase: state.phase, term: state.term, executorId: state.executorId }
  }
  if (state.executorId !== localId) {
    return { status: 'not_authorized', occurrenceId, reason: 'not_executor', phase: state.phase, term: state.term, executorId: state.executorId }
  }
  if (state.commitTerm === null) {
    return { status: 'not_authorized', occurrenceId, reason: 'no_ballot', phase: state.phase, term: state.term, executorId: state.executorId }
  }
  const ballotRow = readBallotRow(db, occurrenceId, state.commitTerm)
  if (!ballotRow) {
    return { status: 'not_authorized', occurrenceId, reason: 'no_ballot', phase: state.phase, term: state.term, executorId: state.executorId }
  }
  const ballot = toBallot(ballotRow)
  if (!ballotSatisfies(plan, ballot, localId)) {
    return { status: 'not_authorized', occurrenceId, reason: 'no_ballot', phase: state.phase, term: state.term, executorId: state.executorId }
  }
  const result = db.prepare(
    `UPDATE fleet_claim_state
        SET phase = 'starting', started_at = ?, updated_at = ?
      WHERE occurrence_id = ? AND phase = 'prepared' AND executor_id = ? AND commit_term = ?`
  ).run(now, now, occurrenceId, localId, state.commitTerm)
  if (result.changes === 1) {
    return { status: 'authorized', occurrenceId, term: state.commitTerm, executorId: localId, startedAt: now }
  }
  const current = readState(db, plan)
  if (current.phase === 'starting' || current.phase === 'started' || current.phase === 'unknown' || current.phase === 'completed') {
    return {
      status: 'already_started',
      occurrenceId,
      phase: current.phase,
      term: current.commitTerm ?? current.term,
      executorId: current.executorId ?? localId
    }
  }
  return { status: 'not_authorized', occurrenceId, reason: 'not_prepared', phase: current.phase, term: current.term, executorId: current.executorId }
}

function recordStartedTx(db: Database.Database, localId: string, occurrenceId: string, runRef: string | undefined, now: number): boolean {
  const planRow = readPlanRow(db, occurrenceId)
  if (!planRow) return false
  const plan = parseStoredPlan(planRow)
  const state = readState(db, plan)
  if (state.executorId !== localId) return false
  if (state.phase === 'starting') {
    const result = db.prepare(
      `UPDATE fleet_claim_state
          SET phase = 'started', run_ref = COALESCE(?, run_ref), started_at = COALESCE(started_at, ?), updated_at = ?
        WHERE occurrence_id = ? AND phase = 'starting' AND executor_id = ?`
    ).run(runRef ?? null, now, now, occurrenceId, localId)
    return result.changes === 1
  }
  if (state.phase === 'started') {
    if (runRef !== undefined && state.runRef !== null && state.runRef !== runRef) return false
    if (state.runRef === null && runRef !== undefined) {
      db.prepare(
        `UPDATE fleet_claim_state SET run_ref = ?, updated_at = ? WHERE occurrence_id = ? AND phase = 'started' AND run_ref IS NULL`
      ).run(runRef, now, occurrenceId)
    }
    return true
  }
  return false
}

function recordCompletedTx(db: Database.Database, localId: string, occurrenceId: string, now: number): boolean {
  const planRow = readPlanRow(db, occurrenceId)
  if (!planRow) return false
  const plan = parseStoredPlan(planRow)
  const state = readState(db, plan)
  if (state.executorId !== localId) return false
  if (state.phase === 'completed') return true
  if (state.phase !== 'starting' && state.phase !== 'started') return false
  const result = db.prepare(
    `UPDATE fleet_claim_state SET phase = 'completed', updated_at = ?
      WHERE occurrence_id = ? AND phase IN ('starting', 'started') AND executor_id = ?`
  ).run(now, occurrenceId, localId)
  return result.changes === 1
}

function releaseLocalPrepared(db: Database.Database, plan: StoredPlan, localId: string, now: number): FleetClaimRelease | null {
  return withTransaction(db, () => {
    const state = readState(db, plan)
    if (state.phase !== 'prepared' || state.executorId !== localId || state.commitTerm === null) return null
    if (readRelease(db, plan.occurrenceId, localId)) return null
    const result = db.prepare(
      `UPDATE fleet_claim_state SET phase = 'cancelled', updated_at = ?
        WHERE occurrence_id = ? AND phase = 'prepared' AND executor_id = ?`
    ).run(now, plan.occurrenceId, localId)
    if (result.changes !== 1) return null
    db.prepare(
      'INSERT INTO fleet_claim_release (occurrence_id, executor_id, term, released_at) VALUES (?, ?, ?, ?)'
    ).run(plan.occurrenceId, localId, state.commitTerm, now)
    return { occurrenceId: plan.occurrenceId, executorId: localId, term: state.commitTerm, releasedAt: now }
  })
}

function statusView(db: Database.Database, localId: string, occurrenceId: string): FleetClaimStatusView | undefined {
  const planRow = readPlanRow(db, occurrenceId)
  if (!planRow) return undefined
  const plan = parseStoredPlan(planRow)
  const state = readState(db, plan)
  const voteRow = readVoteRow(db, occurrenceId, localId)
  const ballotRow = state.commitTerm !== null ? readBallotRow(db, occurrenceId, state.commitTerm) : undefined
  return {
    state,
    plan: { occurrenceId: plan.occurrenceId, mode: plan.mode, voterIds: plan.voterIds, fingerprint: plan.fingerprint },
    vote: voteRow ? toVote(voteRow) : null,
    releases: readReleases(db, occurrenceId),
    ballot: ballotRow ? toBallot(ballotRow) : null
  }
}

interface StateDigest {
  phase: FleetClaimPhase
  term: number
  executorId: string | null
  commitTerm: number | null
}

function digest(state: FleetClaimState): StateDigest {
  return { phase: state.phase, term: state.term, executorId: state.executorId, commitTerm: state.commitTerm }
}

function parseDigest(value: unknown): StateDigest | null {
  const record = asRecord(value)
  if (!record) return null
  const phase = record.phase
  if (typeof phase !== 'string' || !PHASES.has(phase)) return null
  const term = record.term
  if (!Number.isSafeInteger(term) || (term as number) < 0) return null
  const executorId = record.executorId
  const commitTerm = record.commitTerm
  if (executorId !== null && typeof executorId !== 'string') return null
  if (commitTerm !== null && (!Number.isSafeInteger(commitTerm) || (commitTerm as number) < 0)) return null
  return {
    phase: phase as FleetClaimPhase,
    term: term as number,
    executorId: executorId as string | null,
    commitTerm: commitTerm as number | null
  }
}

function claimError(error: string): { op: 'claim.error'; error: string } {
  return { op: 'claim.error', error }
}

async function handleRequest(
  db: Database.Database,
  localId: string,
  now: () => number,
  peerId: string,
  request: unknown
): Promise<unknown> {
  try {
    if (typeof peerId !== 'string' || !peerId) return claimError('invalid_peer')
    const record = asRecord(request)
    if (!record) return claimError('invalid_request')
    const op = record.op
    if (typeof op !== 'string' || !op.startsWith('claim.')) return claimError('unknown_op')
    const occurrenceId = typeof record.occurrenceId === 'string' && record.occurrenceId ? record.occurrenceId : null
    if (!occurrenceId) return claimError('invalid_request')
    const planRow = readPlanRow(db, occurrenceId)
    if (!planRow) return claimError('unknown_occurrence')
    const plan = parseStoredPlan(planRow)
    if (!plan.voterIds.includes(localId)) return claimError('not_member')
    if (!plan.voterIds.includes(peerId)) return claimError('not_member')
    if (op === 'claim.vote') {
      const term = record.term
      const executorId = record.executorId
      if (!positiveSafeInt(term) || typeof executorId !== 'string' || !executorId) return claimError('invalid_request')
      if (record.mode !== undefined && record.mode !== plan.mode) return claimError('mode_mismatch')
      const outcome = castVote(db, plan, localId, { term, executorId }, now())
      return {
        op: 'claim.vote_result',
        occurrenceId,
        term,
        executorId,
        voterId: localId,
        status: outcome.status,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(outcome.highestTerm !== undefined ? { highestTerm: outcome.highestTerm } : {}),
        state: digest(outcome.state)
      }
    }
    if (op === 'claim.release') {
      const term = record.term
      const executorId = record.executorId
      if (!positiveSafeInt(term) || typeof executorId !== 'string' || !executorId) return claimError('invalid_request')
      if (executorId !== peerId) return claimError('forged_sender')
      const outcome = applyRelease(db, plan, localId, { term, executorId }, now())
      return {
        op: 'claim.release_result',
        occurrenceId,
        term,
        executorId,
        voterId: localId,
        status: outcome.status,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        state: digest(outcome.state)
      }
    }
    if (op === 'claim.status') {
      const state = readState(db, plan)
      const voteRow = readVoteRow(db, occurrenceId, localId)
      return {
        op: 'claim.status_result',
        occurrenceId,
        voterId: localId,
        state: digest(state),
        vote: voteRow ? toVote(voteRow) : null,
        releases: readReleases(db, occurrenceId)
      }
    }
    return claimError('unknown_op')
  } catch (error) {
    if (error instanceof FleetClaimError) return claimError(error.code)
    return claimError('internal_error')
  }
}

type PeerCallResult = { ok: true; value: unknown } | { ok: false; error: 'timeout' | 'transport_error' }

async function callWithTimeout(
  transport: FleetClaimTransport,
  peerId: string,
  request: unknown,
  timeoutMs: number
): Promise<PeerCallResult> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const value = await Promise.race([
      transport.call(peerId, request),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('fleet_claim_call_timeout')), timeoutMs)
        timer.unref?.()
      })
    ])
    return { ok: true, value }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error && error.message === 'fleet_claim_call_timeout' ? 'timeout' : 'transport_error'
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function readPeers(transport: FleetClaimTransport): FleetPeer[] {
  try {
    const list = transport.peers()
    if (!Array.isArray(list)) return []
    return list.filter(peer =>
      peer && typeof peer.id === 'string' && peer.id.length > 0 && typeof peer.online === 'boolean'
    )
  } catch {
    return []
  }
}

interface ParsedVoteReply {
  status: 'voted' | 'rejected'
  reason?: string
  highestTerm?: number
  state: StateDigest | null
}

function parseVoteReply(
  peerId: string,
  occurrenceId: string,
  term: number,
  executorId: string,
  value: unknown
): ParsedVoteReply | null {
  const record = asRecord(value)
  if (!record) return null
  if (record.op === 'claim.error') {
    return { status: 'rejected', reason: typeof record.error === 'string' ? record.error : 'peer_error', state: null }
  }
  if (record.op !== 'claim.vote_result') return null
  if (record.occurrenceId !== occurrenceId || record.voterId !== peerId || record.term !== term || record.executorId !== executorId) return null
  const state = parseDigest(record.state)
  if (record.status === 'voted') return { status: 'voted', state }
  if (record.status === 'rejected') {
    return {
      status: 'rejected',
      reason: typeof record.reason === 'string' ? record.reason : 'rejected',
      ...(positiveSafeInt(record.highestTerm) ? { highestTerm: record.highestTerm } : {}),
      state
    }
  }
  return null
}

function terminalPhase(phase: FleetClaimPhase | undefined, fallback: 'started' | 'unknown'): 'starting' | 'started' | 'unknown' | 'completed' {
  if (phase === 'starting' || phase === 'started' || phase === 'completed' || phase === 'unknown') return phase
  return fallback
}

function localVoteRejectionDecision(
  plan: StoredPlan,
  localId: string,
  outcome: VoteOutcome,
  term: number
): FleetClaimDecision {
  const state = outcome.state
  const reason = outcome.reason ?? 'vote_rejected'
  if (reason === 'unknown_state' || state.phase === 'unknown' || state.phase === 'starting') {
    return {
      status: 'unknown',
      occurrenceId: plan.occurrenceId,
      mode: plan.mode,
      term: state.commitTerm ?? state.term,
      executorId: state.executorId,
      phase: state.phase,
      reason: state.phase === 'starting' ? 'start_possible' : reason
    }
  }
  if (reason === 'started' && (state.phase === 'started' || state.phase === 'completed')) {
    return {
      status: 'already_started',
      occurrenceId: plan.occurrenceId,
      mode: plan.mode,
      term: state.commitTerm ?? state.term,
      executorId: state.executorId ?? localId,
      phase: state.phase
    }
  }
  return {
    status: 'pending',
    occurrenceId: plan.occurrenceId,
    mode: plan.mode,
    term: outcome.highestTerm ?? term,
    reason
  }
}

async function broadcastRelease(
  plan: StoredPlan,
  release: FleetClaimRelease,
  localId: string,
  transport: FleetClaimTransport,
  timeoutMs: number
): Promise<void> {
  const online = new Set(readPeers(transport).filter(peer => peer.online).map(peer => peer.id))
  const targets = plan.voterIds.filter(id => id !== localId && online.has(id))
  await Promise.all(targets.map(peerId => callWithTimeout(
    transport,
    peerId,
    { op: 'claim.release', occurrenceId: plan.occurrenceId, term: release.term, executorId: release.executorId },
    timeoutMs
  )))
}

function finishPrepareDecision(
  db: Database.Database,
  plan: StoredPlan,
  localId: string,
  term: number,
  voted: ReadonlySet<string>,
  quorum: FleetClaimQuorum,
  partitionRisk: boolean,
  assurance: 'quorum' | 'confirmed' | 'single',
  now: number
): FleetClaimDecision {
  const prepared = prepareLocal(db, plan, localId, term, [...voted].sort(), now)
  if (prepared.status === 'rejected') {
    const reason = prepared.reason ?? 'prepare_rejected'
    if (reason === 'started' || reason === 'unknown_state') {
      return localVoteRejectionDecision(plan, localId, { status: 'rejected', reason, state: prepared.state }, term)
    }
    return {
      status: 'pending',
      occurrenceId: plan.occurrenceId,
      mode: plan.mode,
      term,
      reason,
      quorum,
      partitionRisk
    }
  }
  return {
    status: 'execute',
    occurrenceId: plan.occurrenceId,
    mode: plan.mode,
    term,
    executorId: localId,
    local: true,
    assurance,
    partitionRisk,
    quorum
  }
}

export interface FleetClaims {
  readonly localId: string
  /** Persists the authoritative plan on this machine. Re-registering a changed plan throws `plan_mismatch`. */
  registerPlan(plan: FleetOccurrencePlan): void
  /** Votes/coordinates for one logical occurrence. Does not launch anything. */
  decide(plan: FleetOccurrencePlan): Promise<FleetClaimDecision>
  /** Commit point before launching a run. Succeeds at most once per occurrence. */
  beginStart(occurrenceId: string): FleetClaimStartResult
  /** Records that the launched run actually started; does not grant execution. */
  recordStarted(occurrenceId: string, runRef?: string): boolean
  recordCompleted(occurrenceId: string): boolean
  /** Cancels a prepared (never-committed) grant and notifies voters so another machine may be elected. */
  releasePrepared(occurrenceId: string): Promise<FleetClaimRelease | null>
  /** Inbound dispatcher for `claim.*` RPCs; `peerId` is authenticated by the transport layer. */
  handle(peerId: string, request: unknown): Promise<unknown>
  status(occurrenceId: string): FleetClaimStatusView | undefined
}

/**
 * Scheduler hand-off:
 * 1. On each paired machine, `registerPlan(plan)` at schedule load (same occurrenceId, mode, voterIds).
 * 2. When an occurrence becomes due, call `decide(plan)`.
 * 3. Launch only when `decide` returns `execute`, and only after `beginStart(occurrenceId)` returns
 *    `authorized`. Call `recordStarted(occurrenceId, runId)` once the run exists and `recordCompleted`
 *    when it ends. `delegated` means the named peer's scheduler owns the attempt; `pending` means wait
 *    and retry later; `unknown`/`already_started` mean never launch or re-dispatch this occurrence.
 *    In `available` mode `partitionRisk` is explicit so a caller may refuse to launch on an exposed
 *    partition; `strict` only returns `execute` after a fixed majority.
 * 4. Abandoning a prepared grant before `beginStart` uses `releasePrepared`; after `beginStart` it is
 *    never reassignable, even if the executor disappears.
 */
export function createFleetClaims(options: FleetClaimOptions): FleetClaims {
  const db = options?.db
  if (!db) throw new Error('fleet_claim_db_required')
  const transport = options.transport
  if (
    !transport ||
    typeof transport.localId !== 'string' ||
    !transport.localId ||
    typeof transport.peers !== 'function' ||
    typeof transport.call !== 'function'
  ) {
    throw new Error('fleet_claim_transport_required')
  }
  ensureFleetClaimSchema(db)
  const localId = transport.localId
  const now = options.now ?? Date.now
  const timeoutMs = typeof options.callTimeoutMs === 'number' && options.callTimeoutMs > 0
    ? options.callTimeoutMs
    : 5000

  const decide = async (inputPlan: FleetOccurrencePlan): Promise<FleetClaimDecision> => {
    const plan = registerPlanRow(db, inputPlan, now())
    const base = { occurrenceId: plan.occurrenceId, mode: plan.mode }
    if (!plan.voterIds.includes(localId)) {
      return { status: 'pending', ...base, term: 0, reason: 'not_member' }
    }
    const state = readState(db, plan)
    if (state.phase === 'unknown') {
      return {
        status: 'unknown', ...base,
        term: state.commitTerm ?? state.term,
        executorId: state.executorId,
        phase: state.phase,
        reason: 'previous_start_unknown'
      }
    }
    if (state.phase === 'starting') {
      return {
        status: 'unknown', ...base,
        term: state.commitTerm ?? state.term,
        executorId: state.executorId,
        phase: state.phase,
        reason: 'start_possible'
      }
    }
    if (state.phase === 'started' || state.phase === 'completed') {
      return {
        status: 'already_started', ...base,
        term: state.commitTerm ?? state.term,
        executorId: state.executorId ?? localId,
        phase: state.phase
      }
    }
    const peerList = readPeers(transport)
    const onlineIds = new Set(peerList.filter(peer => peer.online && plan.voterIds.includes(peer.id)).map(peer => peer.id))
    onlineIds.add(localId)
    const connectedVoterIds = plan.voterIds.filter(id => onlineIds.has(id))
    const partitionRisk = plan.mode === 'available' && connectedVoterIds.length < plan.voterIds.length
    if (state.phase === 'prepared') {
      if (state.executorId === localId) {
        if (readRelease(db, plan.occurrenceId, localId)) {
          return {
            status: 'unknown', ...base,
            term: state.commitTerm ?? state.term,
            executorId: localId,
            phase: state.phase,
            reason: 'released_while_prepared'
          }
        }
        let ballot: FleetClaimBallot
        try {
          if (state.commitTerm === null) throw new FleetClaimError('corrupted_state')
          const row = readBallotRow(db, plan.occurrenceId, state.commitTerm)
          if (!row) throw new FleetClaimError('corrupted_state')
          ballot = toBallot(row)
        } catch {
          return {
            status: 'unknown', ...base,
            term: state.commitTerm ?? state.term,
            executorId: localId,
            phase: state.phase,
            reason: 'prepared_without_valid_ballot'
          }
        }
        if (!ballotSatisfies(plan, ballot, localId)) {
          return {
            status: 'unknown', ...base,
            term: state.commitTerm ?? state.term,
            executorId: localId,
            phase: state.phase,
            reason: 'prepared_without_valid_ballot'
          }
        }
        const quorum: FleetClaimQuorum = {
          mode: plan.mode,
          required: plan.mode === 'strict' ? Math.floor(plan.voterIds.length / 2) + 1 : Math.max(1, ballot.voterIds.length),
          received: ballot.voterIds.length,
          voterIds: plan.voterIds,
          reachableVoterIds: connectedVoterIds
        }
        return {
          status: 'execute', ...base,
          term: state.commitTerm ?? state.term,
          executorId: localId,
          local: true,
          assurance: 'prepared',
          partitionRisk,
          quorum
        }
      }
      if (state.executorId) {
        return {
          status: 'delegated', ...base,
          term: state.commitTerm ?? state.term,
          executorId: state.executorId,
          local: false,
          partitionRisk
        }
      }
      return { status: 'pending', ...base, term: state.term, reason: 'prepared_executor_missing', partitionRisk }
    }
    const localRelease = readRelease(db, plan.occurrenceId, localId)
    if (localRelease) {
      await broadcastRelease(plan, localRelease, localId, transport, timeoutMs)
    }
    const releases = readReleases(db, plan.occurrenceId)
    const releasedIds = new Set(releases.map(release => release.executorId))
    const candidates = connectedVoterIds.filter(id => !releasedIds.has(id))
    const preferred = candidates[0]
    if (!preferred) {
      return { status: 'pending', ...base, term: state.term, reason: 'no_candidate', partitionRisk }
    }
    if (preferred !== localId) {
      return {
        status: 'delegated', ...base,
        term: state.term,
        executorId: preferred,
        local: false,
        partitionRisk
      }
    }
    const localVote = readVoteRow(db, plan.occurrenceId, localId)
    let term: number
    if (localVote) {
      if (localVote.executor_id !== localId) {
        const priorRelease = readRelease(db, plan.occurrenceId, localVote.executor_id)
        if (!priorRelease || priorRelease.term !== localVote.term) {
          // The prior executor is not a connected candidate and never released this term. Its
          // local prepared/starting state is not visible here, so we cannot prove it did not
          // start; keep the revote gate and surface unknown instead of pending forever.
          return {
            status: 'unknown', ...base,
            term: Math.max(state.term, localVote.term),
            executorId: localVote.executor_id,
            phase: 'unknown',
            reason: 'revote_not_released'
          }
        }
        term = Math.max(state.term, localVote.term) + 1
      } else {
        term = state.term === localVote.term ? localVote.term : Math.max(state.term, localVote.term) + 1
      }
    } else {
      term = state.term + 1
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      const selfOutcome = castVote(db, plan, localId, { term, executorId: localId }, now())
      if (selfOutcome.status === 'rejected') {
        if (selfOutcome.reason === 'stale_term' && selfOutcome.highestTerm !== undefined && attempt === 0) {
          syncTerm(db, plan.occurrenceId, selfOutcome.highestTerm, now())
          term = selfOutcome.highestTerm + 1
          continue
        }
        return localVoteRejectionDecision(plan, localId, selfOutcome, term)
      }
      const targets = plan.mode === 'strict'
        ? plan.voterIds.filter(id => id !== localId)
        : connectedVoterIds.filter(id => id !== localId)
      const replies = await Promise.all(targets.map(async peerId => ({
        peerId,
        result: await callWithTimeout(transport, peerId, {
          op: 'claim.vote', occurrenceId: plan.occurrenceId, term, executorId: localId, mode: plan.mode
        }, timeoutMs)
      })))
      const voted = new Set<string>([localId])
      let staleHigh: number | undefined
      let terminal: { kind: 'started' | 'unknown'; digest: StateDigest | null } | undefined
      let pendingReason: string | undefined
      let strictRejectReason: string | undefined
      let blockedReason: string | undefined
      for (const { peerId, result } of replies) {
        const isConnected = connectedVoterIds.includes(peerId)
        if (!result.ok) {
          if (plan.mode === 'available' && isConnected) {
            pendingReason = pendingReason ?? (result.error === 'timeout' ? 'peer_timeout' : 'peer_unreachable')
          }
          continue
        }
        const parsed = parseVoteReply(peerId, plan.occurrenceId, term, localId, result.value)
        if (!parsed) {
          if (plan.mode === 'available' && isConnected) pendingReason = pendingReason ?? 'malformed_reply'
          continue
        }
        if (parsed.status === 'voted') {
          const phase = parsed.state?.phase
          if (phase === 'unknown') terminal = terminal ?? { kind: 'unknown', digest: parsed.state }
          else if (phase === 'starting' || phase === 'started' || phase === 'completed') {
            terminal = terminal ?? { kind: 'started', digest: parsed.state }
          } else voted.add(peerId)
          continue
        }
        const reason = parsed.reason ?? 'rejected'
        if (reason === 'stale_term' || reason === 'vote_conflict') {
          if (parsed.highestTerm !== undefined) staleHigh = Math.max(staleHigh ?? 0, parsed.highestTerm)
          if (isConnected) pendingReason = pendingReason ?? reason
        } else if (reason === 'unknown_state') {
          terminal = terminal ?? { kind: 'unknown', digest: parsed.state }
        } else if (reason === 'started') {
          terminal = terminal ?? { kind: 'started', digest: parsed.state }
        } else if (plan.mode === 'available' && isConnected) {
          pendingReason = pendingReason ?? reason
        } else {
          strictRejectReason = strictRejectReason ?? reason
        }
        if (reason === 'revote_not_released' || reason === 'vote_conflict') {
          // A peer still holds a vote for another executor without a release; that executor may
          // already have started, so the occurrence must surface unknown rather than wait forever.
          blockedReason = blockedReason ?? reason
        }
      }
      if (terminal) {
        if (terminal.kind === 'unknown') {
          return {
            status: 'unknown', ...base,
            term: terminal.digest?.commitTerm ?? terminal.digest?.term ?? term,
            executorId: terminal.digest?.executorId ?? null,
            phase: terminal.digest?.phase ?? 'unknown',
            reason: 'peer_reported_possible_start'
          }
        }
        const resolvedPhase = terminalPhase(terminal.digest?.phase, 'started')
        if (resolvedPhase === 'starting' || resolvedPhase === 'unknown') {
          return {
            status: 'unknown', ...base,
            term: terminal.digest?.commitTerm ?? terminal.digest?.term ?? term,
            executorId: terminal.digest?.executorId ?? localId,
            phase: resolvedPhase,
            reason: resolvedPhase === 'starting' ? 'peer_reported_start_possible' : 'peer_reported_possible_start'
          }
        }
        return {
          status: 'already_started', ...base,
          term: terminal.digest?.commitTerm ?? terminal.digest?.term ?? term,
          executorId: terminal.digest?.executorId ?? localId,
          phase: resolvedPhase
        }
      }
      if (staleHigh !== undefined && staleHigh >= term && attempt === 0) {
        syncTerm(db, plan.occurrenceId, staleHigh, now())
        term = staleHigh + 1
        continue
      }
      if (plan.mode === 'strict') {
        const required = Math.floor(plan.voterIds.length / 2) + 1
        const quorum: FleetClaimQuorum = {
          mode: 'strict', required, received: voted.size, voterIds: plan.voterIds, reachableVoterIds: connectedVoterIds
        }
        if (voted.size < required) {
          const reason = staleHigh !== undefined && staleHigh >= term ? 'stale_term' : strictRejectReason ?? 'no_quorum'
          if (blockedReason !== undefined) {
            return {
              status: 'unknown', ...base, term,
              executorId: null,
              phase: 'unknown',
              reason: blockedReason
            }
          }
          return { status: 'pending', ...base, term, reason, quorum, partitionRisk: false }
        }
        return finishPrepareDecision(db, plan, localId, term, voted, quorum, false, 'quorum', now())
      }
      const unconfirmed = connectedVoterIds.filter(id => id !== localId && !voted.has(id))
      const quorum: FleetClaimQuorum = {
        mode: 'available', required: connectedVoterIds.length, received: voted.size, voterIds: plan.voterIds, reachableVoterIds: connectedVoterIds
      }
      if (unconfirmed.length > 0 || pendingReason) {
        if (blockedReason !== undefined) {
          return {
            status: 'unknown', ...base, term,
            executorId: null,
            phase: 'unknown',
            reason: blockedReason
          }
        }
        return { status: 'pending', ...base, term, reason: pendingReason ?? 'peer_unconfirmed', partitionRisk, quorum }
      }
      const assurance = connectedVoterIds.length === 1 ? 'single' as const : 'confirmed' as const
      return finishPrepareDecision(db, plan, localId, term, voted, quorum, partitionRisk, assurance, now())
    }
    return { status: 'pending', ...base, term, reason: 'stale_term', partitionRisk }
  }

  return {
    localId,
    registerPlan: (plan) => { registerPlanRow(db, plan, now()) },
    decide,
    beginStart: (occurrenceId) => withTransaction(db, () => beginStartTx(db, localId, occurrenceId, now())),
    recordStarted: (occurrenceId, runRef) => withTransaction(db, () => recordStartedTx(db, localId, occurrenceId, runRef, now())),
    recordCompleted: (occurrenceId) => withTransaction(db, () => recordCompletedTx(db, localId, occurrenceId, now())),
    releasePrepared: async (occurrenceId) => {
      const planRow = readPlanRow(db, occurrenceId)
      if (!planRow) return null
      const plan = parseStoredPlan(planRow)
      const release = releaseLocalPrepared(db, plan, localId, now())
      if (!release) return null
      await broadcastRelease(plan, release, localId, transport, timeoutMs)
      return release
    },
    handle: (peerId, request) => handleRequest(db, localId, now, peerId, request),
    status: (occurrenceId) => statusView(db, localId, occurrenceId)
  }
}
