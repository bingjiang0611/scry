import { existsSync } from 'node:fs'
import type { RunRegistry, RunRegistryControl, RunRegistryState } from '../../main/run-registry'
import { BodyStore } from './body-store'
import { assertBoundedPayload, assertNoUsageNumbersInEvent, canonicalJson } from './canonical-json'
import {
  openOrchestrationDatabase,
  type OpenOrchestrationDbOptions,
  type OrchestrationDbHandle,
  type WalCheckpointResult,
  type WalCheckpointSample
} from './db'
import { getEffectPolicy } from './effect-policy'
import type { SessionMessageGrantRow } from './types'
import {
  deleteSessionWithErasure,
  pruneEventsInDb,
  resumeBodyErasure,
  stopRunBypassingFenceInRegistry,
  unlinkUnreferencedExternalBodyInDb,
  verifyReplayConsistencyInDb,
  type DeleteSessionInput,
  type DeleteSessionOutcome
} from './event-sink-maintenance'
import {
  findActiveGrantRaw,
  listAllEventsRaw,
  listAllOutboxRaw,
  listSessionRunsAfterRaw,
  readGrantRaw,
  readInteractionRaw,
  readLimitCountRaw,
  readNextTurnOrdinalRaw,
  readReceiptRaw,
  readRunRaw,
  readSessionByConversation,
  readSessionRaw,
  readTurnByRunIdRaw,
  readTurnRaw
} from './event-sink-queries'
import { WalCheckpointController } from './wal-checkpoint-controller'
import { prepareEventSinkStatements, type EventSinkStatements } from './event-sink-statements'
import { createOrchestratorReadView } from './read-view'
import { buildRollbackRejection, isFatalOrchestrationStoreError, isRetryableOrchestrationStoreError } from './store-fault'
import { executeSessionDeleteCommand } from './session-delete-command'
import { decide, type DecisionResult, type OrchestrationCommand, type OrchestratorReadView } from './orchestrator'
import { acceptDecision } from './orchestrator-handlers'
import { applyEventToProjection } from './projection'
import {
  LOCAL_USER_ACTOR,
  ORCHESTRATION_EVENT_TYPES,
  OrchestrationStoreError,
  type CommandReceiptRow,
  type InteractionProjectionRow,
  type OrchestrationEventRow,
  type OutboxEffectRow,
  type RunProjectionRow,
  type SessionProjectionRow,
  type TurnProjectionRow
} from './types'

export type { DeleteSessionInput, DeleteSessionOutcome } from './event-sink-maintenance'

export interface EventSinkOptions extends OpenOrchestrationDbOptions {
  authorizedActors?: Iterable<string>
  maxActiveRuns?: number
  isProviderAuthenticating?: (provider: string, profile: string | null) => boolean
  checkpointIntervalMs?: number
  beforeCommitHook?: () => void
}

export interface EventSinkTxExtras {
  legacyLedgerSeq?: number
  legacyRunMapping?: { ledgerRunId: string; runId: string }
  requireExternalBodyDurable?: boolean
  expectedSessionDeleteEpoch?: number
}

export class EventSink {
  readonly handle: OrchestrationDbHandle
  readonly bodyStore: BodyStore
  #authorizedActors: Set<string>
  #maxActiveRuns: number
  #isProviderAuthenticating: (provider: string, profile: string | null) => boolean
  #beforeCommitHook?: () => void
  #writeIndeterminate = false
  #walModeEnforced = false
  #inBatchTransaction = false
  #wal: WalCheckpointController
  #onCommit?: (seq: number) => void
  #sessionDeleteEpoch = new Map<string, number>()
  #stmts: EventSinkStatements

  private constructor(handle: OrchestrationDbHandle, options: EventSinkOptions) {
    this.handle = handle
    this.bodyStore = new BodyStore(handle.orchestrationDir)
    this.#authorizedActors = new Set(['system', LOCAL_USER_ACTOR, ...(options.authorizedActors ?? [])])
    this.#maxActiveRuns = options.maxActiveRuns ?? 8
    this.#isProviderAuthenticating = options.isProviderAuthenticating ?? (() => false)
    this.#wal = new WalCheckpointController(
      { handle, isFenced: () => this.#writeIndeterminate },
      options.checkpointIntervalMs ?? 500
    )
    this.#beforeCommitHook = options.beforeCommitHook
    this.#stmts = prepareEventSinkStatements(handle.db)
    this.#walModeEnforced = existsSync(`${handle.dbPath}-wal`)
  }

  setCheckpointObserver(observer: ((sample: WalCheckpointSample) => void) | undefined): void {
    this.#wal.setObserver(observer)
  }

  setCommitObserver(observer: ((seq: number) => void) | undefined): void {
    this.#onCommit = observer
  }

  #maxSeqStatement: { get(): unknown } | undefined

  #notifyCommitted(): void {
    if (!this.#onCommit || !this.handle.db.open) return
    try {
      this.#maxSeqStatement ??= this.handle.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM orch_event')
      const row = this.#maxSeqStatement.get() as { seq: number }
      this.#onCommit(Number(row.seq))
    } catch {
    }
  }

  checkpointCount(): number { return this.#wal.count() }

  walFileBytes(): number { return this.handle.db.open ? this.handle.walFileBytes() : 0 }

  setLockingMode(mode: 'normal' | 'exclusive'): void { this.#wal.setLockingMode(mode) }

  recordExternalCheckpoint(sample: WalCheckpointSample): void { this.#wal.recordExternal(sample) }

  private scheduleIdleCheckpoint(): void { this.#wal.scheduleIdle() }

  checkpointPassive(): WalCheckpointResult { return this.#wal.passive() }

  checkpointTruncate(): WalCheckpointResult { return this.#wal.truncate() }

  getSessionDeleteEpoch(sessionKey: string): number {
    return this.#sessionDeleteEpoch.get(sessionKey) ?? 0
  }

  private enforceModesOnceForWal(): void {
    if (this.#walModeEnforced) return
    if (existsSync(`${this.handle.dbPath}-wal`)) {
      this.handle.enforceModes()
      this.#walModeEnforced = true
    }
  }

  static open(options: EventSinkOptions): EventSink {
    const handle = openOrchestrationDatabase(options)
    const sink = new EventSink(handle, options)
    const erasure = resumeBodyErasure(handle.db, sink.bodyStore)
    if (erasure.error) console.warn('[scry] orchestration body erasure pending:', erasure.error)
    return sink
  }

  isWriteIndeterminate(): boolean {
    return this.#writeIndeterminate
  }

  fenceOnFatal(error: unknown): boolean {
    if (!isFatalOrchestrationStoreError(error)) return false
    this.#writeIndeterminate = true
    return true
  }

  authorizeActor(actor: string): void {
    this.#authorizedActors.add(actor)
  }

  private assertDeterminate(): void {
    if (this.#writeIndeterminate) {
      throw new OrchestrationStoreError('orchestration_write_indeterminate')
    }
  }

  private tripFence(error: unknown): never {
    this.#writeIndeterminate = true
    const message = error instanceof Error ? error.message : String(error)
    throw new OrchestrationStoreError('orchestration_write_indeterminate', message)
  }

  private createReadView(): OrchestratorReadView {
    return createOrchestratorReadView({
      stmts: this.#stmts,
      authorizedActors: this.#authorizedActors,
      maxActiveRuns: this.#maxActiveRuns,
      isProviderAuthenticating: this.#isProviderAuthenticating,
      nativeSessionSource: this
    })
  }

  execute(command: OrchestrationCommand, txExtras?: EventSinkTxExtras): DecisionResult {
    if (this.#writeIndeterminate) {
      return {
        kind: 'rejected',
        reason: 'orchestration_write_indeterminate',
        sticky: false,
        writeReceipt: false
      }
    }
    if (command.type === 'session.delete') {
      const receipt = this.getReceipt(command.commandId, command.actor)
      if (receipt) {
        if (receipt.payloadSha256 !== command.payloadSha256) {
          return { kind: 'rejected', reason: 'command_payload_conflict', sticky: true, writeReceipt: false }
        }
        return { kind: 'duplicate', receipt }
      }
      if (!this.#authorizedActors.has(command.actor)) {
        return { kind: 'rejected', reason: 'invalid_target', sticky: true, writeReceipt: false }
      }
      const outcome = executeSessionDeleteCommand(this, command)
      if (outcome.status === 'unavailable') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false }
      }
      return acceptDecision(command, [], [], { sessionKey: command.payload.sessionKey, ...outcome })
    }
    if (command.type === 'run.submit') {
      const body = command.payload.body
      if (
        txExtras?.expectedSessionDeleteEpoch !== undefined &&
        command.payload.sessionKey &&
        this.getSessionDeleteEpoch(command.payload.sessionKey) !== txExtras.expectedSessionDeleteEpoch
      ) {
        if (body?.storage === 'external') {
          unlinkUnreferencedExternalBodyInDb(this.handle.db, this.bodyStore, body.sha256)
        }
        return {
          kind: 'rejected',
          reason: 'session_deleted_during_prepare',
          sticky: false,
          writeReceipt: false
        }
      }
      if (txExtras?.requireExternalBodyDurable && body?.storage === 'external') {
        if (!this.bodyStore.hasExternalBody(body.sha256)) {
          throw new OrchestrationStoreError(
            'orchestration_body_corrupt',
            `External body ${body.sha256} must be durable before commit`
          )
        }
      }
    }
    const decision = decide(command, this.createReadView())
    if (decision.kind === 'duplicate') {
      if (txExtras?.legacyLedgerSeq !== undefined) {
        this.advanceLegacyLedgerSeq(txExtras.legacyLedgerSeq)
      }
      return decision
    }
    if (decision.kind === 'rejected' && !decision.writeReceipt) return decision
    return this.commitDecision(decision, txExtras)
  }

  private advanceLegacyLedgerSeq(seq: number): void {
    try {
      this.#stmts.advanceLegacySeq.run(String(seq))
    } catch (error) {
      this.tripFence(error)
    }
  }

  runInBatchTransaction<T>(fn: () => T): T {
    this.assertDeterminate()
    if (this.#inBatchTransaction) return fn()
    const db = this.handle.db
    try {
      const tx = db.transaction(() => {
        this.#inBatchTransaction = true
        try {
          return fn()
        } finally {
          this.#inBatchTransaction = false
        }
      })
      const result = tx()
      this.enforceModesOnceForWal()
      this.scheduleIdleCheckpoint()
      this.#notifyCommitted()
      return result
    } catch (error) {
      if (error instanceof OrchestrationStoreError && error.code !== 'orchestration_write_indeterminate') {
        throw error
      }
      if (!isFatalOrchestrationStoreError(error)) {
        console.warn(
          `[scry] orchestration batch rolled back: ${error instanceof Error ? error.message : String(error)}`
        )
        throw error
      }
      this.tripFence(error)
    }
  }

  /** A1: converts a rolled-back commit into one sticky rejection without fencing the store. */
  private rejectAfterRollback(
    decision: Extract<DecisionResult, { kind: 'accepted' | 'rejected' }>,
    error: unknown
  ): DecisionResult {
    const { receipt, reason } = buildRollbackRejection({
      base: decision.receipt,
      error,
      writeReceipt: (row) => {
        this.handle.db
          .transaction(() => {
            this.#stmts.insertCommand.run(
              row.commandId,
              row.actor,
              row.type,
              row.payloadSha256,
              row.acceptedAt,
              row.status,
              row.reason,
              null,
              null,
              row.principal,
              row.via,
              row.actorRunId
            )
          })()
      }
    })
    // A2: a fatal failure while persisting the receipt is a fence, and `buildRollbackRejection`
    // rethrows it; this function is never reached with a fatal error, so there is nothing to re-check.
    return {
      kind: 'rejected',
      reason,
      sticky: true,
      writeReceipt: Boolean(receipt),
      ...(receipt ? { receipt } : {})
    }
  }

  private commitDecision(
    decision: Extract<DecisionResult, { kind: 'accepted' | 'rejected' }>,
    txExtras?: { legacyLedgerSeq?: number; legacyRunMapping?: { ledgerRunId: string; runId: string } }
  ): DecisionResult {
    const db = this.handle.db
    const writeRows = (): void => {
      let lastSeq: number | null = null
      if (decision.kind === 'accepted') {
        for (const pending of decision.events) {
          if (!ORCHESTRATION_EVENT_TYPES.has(pending.type)) {
            throw new OrchestrationStoreError('orchestration_invalid_event', `Invalid event type: ${pending.type}`)
          }
          assertNoUsageNumbersInEvent(pending.type, pending.payload)
          const payloadJson = assertBoundedPayload(pending.payload)
          const evidenceJson = pending.evidence ? canonicalJson(pending.evidence) : null
          const info = this.#stmts.insertEvent.run(
            pending.eventId,
            pending.at,
            pending.type,
            pending.stream,
            pending.sessionKey,
            pending.runId,
            pending.cwd,
            pending.commandId,
            pending.actor,
            pending.scope,
            payloadJson,
            evidenceJson,
            pending.principal,
            pending.via,
            pending.actorRunId
          )
          const seq = Number(info.lastInsertRowid)
          lastSeq = seq
          if (pending.type === 'run.cancelled' && pending.runId) {
            this.#stmts.voidQueuedStart.run(pending.at, pending.runId)
          }
          applyEventToProjection(db, { ...pending, seq })
          // B2: the projection applied position is recorded in the same transaction, so
          // retention can never delete an event a projection has not consumed.
          db.prepare("INSERT OR REPLACE INTO orch_meta (key, value) VALUES ('projection_applied_seq', ?)").run(
            String(seq)
          )
        }

        const causationSeq = lastSeq ?? 0
        for (const effect of decision.effects) {
          const spec = getEffectPolicy(effect.kind)
          const payloadJson = assertBoundedPayload(effect.payload)
          this.#stmts.insertOutbox.run(
            effect.effectId,
            effect.kind,
            spec.policy,
            effect.runId,
            causationSeq,
            payloadJson,
            effect.state,
            effect.expiresAt,
            effect.leaseOwner,
            effect.claimedAt,
            effect.state === 'done' ? decision.receipt.acceptedAt : null,
            typeof (effect.payload as { sessionKey?: unknown }).sessionKey === 'string'
              ? (effect.payload as { sessionKey: string }).sessionKey
              : null
          )
        }
      }

      const receipt = decision.kind === 'accepted' ? decision.receipt : decision.receipt
      if (receipt) {
        const finalSeq = decision.kind === 'accepted' ? lastSeq : null
        receipt.resultSeq = finalSeq
        this.#stmts.insertCommand.run(
          receipt.commandId,
          receipt.actor,
          receipt.type,
          receipt.payloadSha256,
          receipt.acceptedAt,
          receipt.status,
          receipt.reason,
          receipt.result ? canonicalJson(receipt.result) : null,
          finalSeq,
          receipt.principal,
          receipt.via,
          receipt.actorRunId
        )
      }

      if (txExtras?.legacyRunMapping) {
        this.#stmts.insertLegacyRun.run(txExtras.legacyRunMapping.ledgerRunId, txExtras.legacyRunMapping.runId)
      }
      if (txExtras?.legacyLedgerSeq !== undefined) {
        this.#stmts.advanceLegacySeq.run(String(txExtras.legacyLedgerSeq))
      }

      this.#beforeCommitHook?.()
    }

    if (this.#inBatchTransaction) {
      writeRows()
      return decision
    }
    try {
      db.transaction(writeRows)()
      this.enforceModesOnceForWal()
      this.scheduleIdleCheckpoint()
      this.#notifyCommitted()
      return decision
    } catch (error) {
      if (error instanceof OrchestrationStoreError && error.code !== 'orchestration_write_indeterminate') {
        throw error
      }
      // R8: the lock said nothing about this command, so it must not be recorded as refused.
      if (isRetryableOrchestrationStoreError(error)) {
        throw error instanceof OrchestrationStoreError
          ? error
          : new OrchestrationStoreError('orchestration_db_locked', error instanceof Error ? error.message : String(error))
      }
      if (isFatalOrchestrationStoreError(error)) this.tripFence(error)
      return this.rejectAfterRollback(decision, error)
    }
  }

  stopRunBypassingFence<State extends RunRegistryState, Control extends RunRegistryControl>(
    runId: string,
    registry: RunRegistry<State, Control>,
    stopControl: (control: Control) => void
  ): string[] {
    return stopRunBypassingFenceInRegistry(runId, registry, stopControl)
  }

  deleteSession(input: DeleteSessionInput): DeleteSessionOutcome {
    if (this.#writeIndeterminate) {
      return { status: 'unavailable', error: 'orchestration_write_indeterminate' }
    }
    return deleteSessionWithErasure(
      {
        db: this.handle.db,
        bodyStore: this.bodyStore,
        isFenced: () => this.#writeIndeterminate,
        onFenced: () => {
          this.#writeIndeterminate = true
        },
        bumpDeleteEpoch: (sessionKey) =>
          this.#sessionDeleteEpoch.set(sessionKey, (this.#sessionDeleteEpoch.get(sessionKey) ?? 0) + 1),
        onCommitted: () => {
          this.handle.enforceModes()
          this.scheduleIdleCheckpoint()
          this.#notifyCommitted()
        },
        beforeCommitHook: this.#beforeCommitHook
      },
      input
    )
  }

  pruneEvents(options: { olderThanAt: number }): { deletedEvents: number; prunedThrough: number } {
    this.assertDeterminate()
    try {
      const current = Number(this.getMeta('pruned_through') ?? '0')
      return pruneEventsInDb(this.handle.db, options.olderThanAt, current)
    } catch (error) {
      this.tripFence(error)
    }
  }

  verifyReplayConsistency(): { matches: boolean; diff?: string } {
    this.assertDeterminate()
    return verifyReplayConsistencyInDb(this.handle.db, this.listEvents())
  }

  getMeta(key: string): string | undefined {
    this.assertDeterminate()
    const row = this.handle.db.prepare('SELECT value FROM orch_meta WHERE key = ?').get(key) as
      | { value: string }
      | undefined
    return row?.value
  }

  setMeta(key: string, value: string): void {
    this.assertDeterminate()
    try {
      this.handle.db
        .prepare('INSERT OR REPLACE INTO orch_meta (key, value) VALUES (?, ?)')
        .run(key, value)
    } catch (error) {
      this.tripFence(error)
    }
  }

  getReceipt(commandId: string, actor: string): CommandReceiptRow | undefined {
    this.assertDeterminate()
    return readReceiptRaw(this.#stmts, commandId, actor)
  }

  getRun(runId: string): RunProjectionRow | undefined {
    this.assertDeterminate()
    return readRunRaw(this.#stmts, runId)
  }

  /** W32-A: the grant an agent names, and the live grant for one ordered pair. */
  getGrant(grantId: string): SessionMessageGrantRow | undefined {
    this.assertDeterminate()
    return readGrantRaw(this.#stmts, grantId)
  }

  findActiveGrant(callerSessionKey: string, targetSessionKey: string): SessionMessageGrantRow | undefined {
    this.assertDeterminate()
    return findActiveGrantRaw(this.#stmts, callerSessionKey, targetSessionKey)
  }

  /** W32-A: how many times a ceiling was consumed from `since` on. */
  getLimitCount(kind: string, scopeKey: string, since: number): number {
    this.assertDeterminate()
    return readLimitCountRaw(this.#stmts, kind, scopeKey, since)
  }

  /** The last committed event seq, without materialising the log. */
  lastSeq(): number {
    this.assertDeterminate()
    this.#maxSeqStatement ??= this.handle.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM orch_event')
    const row = this.#maxSeqStatement.get() as { seq: number }
    return Number(row.seq)
  }

  getSession(sessionKey: string): SessionProjectionRow | undefined {
    this.assertDeterminate()
    return readSessionRaw(this.#stmts, sessionKey)
  }

  getSessionByConversation(conversationId: string): SessionProjectionRow | undefined {
    this.assertDeterminate()
    return readSessionByConversation(this.#stmts, conversationId)
  }

  getTurn(sessionKey: string, ordinal: number): TurnProjectionRow | undefined {
    this.assertDeterminate()
    return readTurnRaw(this.handle.db, sessionKey, ordinal)
  }

  /** G6: the runs a rewind would discard, so the refusal is decided before any file is rewritten. */
  listSessionRunsAfter(sessionKey: string, intentSeq: number): RunProjectionRow[] {
    this.assertDeterminate()
    return listSessionRunsAfterRaw(this.#stmts, sessionKey, intentSeq)
  }

  getTurnByRunId(runId: string): TurnProjectionRow | undefined {
    this.assertDeterminate()
    return readTurnByRunIdRaw(this.#stmts, runId)
  }

  getNextTurnOrdinal(sessionKey: string): number {
    this.assertDeterminate()
    return readNextTurnOrdinalRaw(this.#stmts, sessionKey)
  }

  getInteraction(runId: string, questionId: string): InteractionProjectionRow | undefined {
    this.assertDeterminate()
    return readInteractionRaw(this.#stmts, runId, questionId)
  }

  listEvents(): OrchestrationEventRow[] {
    this.assertDeterminate()
    return listAllEventsRaw(this.handle.db)
  }

  listOutbox(): OutboxEffectRow[] {
    this.assertDeterminate()
    return listAllOutboxRaw(this.handle.db)
  }

  close(): void {
    this.#wal.dispose()
    this.handle.close({ skipCheckpoint: this.#writeIndeterminate })
  }
}
