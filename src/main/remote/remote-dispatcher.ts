import { SessionLedger, type RunLifecycle } from './session-ledger'
import { settleEffectRow, type RemoteEffectOutcome } from './effect-settlement'
import { recordRunStage } from '../run-stage-timing'

//   - Exactly one dispatch per intent. The durable recorded->dispatched ledger
//     transition IS the fence: markDispatched is strictly-once, so a concurrent
//     pump or a crash-replay cannot double-invoke the executor.
//   - The dispatch record is durable BEFORE the executor side effect. If the
//     process dies mid-execution the run stays 'dispatched' (ambiguous) and is
//     never silently re-run or marked settled — unknown is not success.
//   - The executor's observed outcome, not the client, drives the terminal state.

// The content channel: the assistant's REAL trace output (raw, bounded) is
// streamed here for the device to render, distinct from the opaque lifecycle
// `progress` markers on the ledger. 'truncated' is appended by the log itself,
// never by an executor, so it is not part of the sink's input union.
export interface RemoteOutputSink {
  append(runId: string, chunk: { kind: 'output' | 'reasoning' | 'tool' | 'tool_result'; text: string }): void
  flush?(runId: string): void | Promise<void>
}

export interface RemoteExecutorInput {
  runId: string
  detail?: string
  // Report an intermediate, non-terminal progress marker (opaque, non-secret).
  progress(detail?: string): void
  // Stream real output content for the device. Always defined; a no-op when no
  // output sink is configured.
  output(chunk: { kind: 'output' | 'reasoning' | 'tool' | 'tool_result'; text: string }): void
  // The Provider or its subscription accepted the start. Until this fires, the durable effect stays running.
  accepted(): void
}

export type RemoteExecutionOutcome = 'cancelled' | void
type TerminalRunLifecycle = Exclude<RunLifecycle, 'recorded' | 'dispatched'>
type AuthorityTerminalLifecycle = TerminalRunLifecycle | 'interrupted'

interface RefusedStart {
  effectId: string
  runId: string
  ledgerRunId: string
  expired: boolean
  reason: string
  detail?: string
}

export interface RemoteExecutor {
  // Resolve on observed completion or cancellation, reject on observed failure. Must be idempotent
  // per runId in case a retry policy calls it again after an ambiguous crash.
  execute(input: RemoteExecutorInput): Promise<RemoteExecutionOutcome>
}

/**
 * B1: the durable outbox owns dispatch ordering. When provided, `pump()` claims from
 * `orch_outbox` instead of scanning every recorded intent, so attempts, leases and
 * per-session FIFO are enforced by the store rather than by in-memory bookkeeping.
 */
export interface RemoteDispatcherOutbox {
  /** Expired rows are reported with the claim so their runs can be cancelled, never dropped. */
  claim(owner: string, now: number): {
    expired: Array<{ effectId: string; runId: string | null }>
    effect?: { effectId: string; kind: string; runId: string | null; payload: string; attempts: number; causationSeq?: number }
  }
  succeed(effectId: string, owner: string, now: number): boolean
  fail(effectId: string, owner: string, now: number, reason: string): boolean
  /** Policy deferral: back to pending without spending an attempt, claimable again at `now + delayMs`. */
  defer(effectId: string, owner: string, reason: string, now: number, delayMs: number): boolean
  wake?(): void
  retry(effectId: string, owner: string, now: number, reason: string): { status: string; delayMs?: number }
  voidExpired(effectId: string, now: number): boolean
  /** Settles an expired pending row whose authority outcome was a refusal or non-cancellation terminal. */
  failExpired(effectId: string, now: number, reason: string): boolean
}

/**
 * B1/A4: effects that are not a run start (stop, answer, writeback, catalog) are executed by the
 * daemon through this hook. Returning `undefined` means this build cannot run that kind, so the
 * row is failed with a reason instead of blocking its session queue forever.
 */


/**
 * G6: most control effects are settled in memory and answer immediately. One — 倒回对话, which must
 * reach the Provider's own conversation — is slow and fallible, so it answers with a promise that the
 * dispatcher settles when it lands. The claim stays held meanwhile, and the row's lease still bounds it.
 */
export type RemoteEffectExecutor = (effect: {
  effectId: string
  kind: string
  runId: string | null
  payload: string
  attempts: number
  causationSeq?: number
}) => RemoteEffectOutcome | Promise<RemoteEffectOutcome>

export interface RemoteDispatcherDependencies {
  ledger: SessionLedger
  outbox?: RemoteDispatcherOutbox
  effectExecutor?: RemoteEffectExecutor
  executor: RemoteExecutor
  outputSink?: RemoteOutputSink
  /** P4-2 authoritative pre-dispatch recheck + fence commit before executor runs. */
  beforeDispatch?(
    runId: string,
    detail?: string
  ):
    | { ok: true }
    | { ok: false; action: 'fail'; reason: string; detail?: string }
    | { ok: false; action: 'requeue'; reason: string; retryAfterMs?: number }
  /** P4-2 authoritative terminal settlement hook after executor finishes. */
  onSettled?(runId: string, lifecycle: TerminalRunLifecycle, detail?: string): void
  /**
   * Progress for outbox runs the ledger does not track (submitted outside the remote gateway).
   * The authority still owns the marker; the ledger is only the device mirror.
   */
  onUnledgeredProgress?(runId: string, detail: string): void
  /**
   * R5: the ledger is keyed by a v4 run id, which differs from the canonical id an outbox row carries.
   * Every ledger read/write goes through this mapping; the executor and the authority keep the
   * canonical id.
   */
  ledgerIdForRun?(runId: string): string
  /**
   * B1: the dispatch reads the request it will execute from the outbox payload, not from the legacy
   * ledger. An external body is read through this hook; absent means the row carries it inline.
   */
  readOutboxBody?(descriptor: { storage: 'inline' | 'external'; sha256: string; bytes: number; inline?: string }): string | undefined
  /** Authority-confirmed terminal lifecycle, so dispatcher refusals never fabricate or mislabel one. */
  terminalForRun?(runId: string): AuthorityTerminalLifecycle | undefined
}

export class RemoteDispatcher {
  #ledger: SessionLedger
  #executor: RemoteExecutor
  #outputSink?: RemoteOutputSink
  #outbox?: RemoteDispatcherOutbox
  #effectExecutor?: RemoteEffectExecutor
  #leaseOwner = `dispatcher:${process.pid}`
  #beforeDispatch?: RemoteDispatcherDependencies['beforeDispatch']
  #onSettled?: RemoteDispatcherDependencies['onSettled']
  #onUnledgeredProgress?: RemoteDispatcherDependencies['onUnledgeredProgress']
  #ledgerIdForRun?: RemoteDispatcherDependencies['ledgerIdForRun']
  #terminalForRun?: RemoteDispatcherDependencies['terminalForRun']
  #inflight = new Set<string>()
  #unreadRefusals = new Map<string, { refusal: RefusedStart; retryAt: number; delayMs: number }>()
  #retryTimer: ReturnType<typeof setTimeout> | null = null
  #retryAt = Infinity
  #retryDeadlines = new Set<number>()
  #disposed = false

  constructor(deps: RemoteDispatcherDependencies) {
    this.#ledger = deps.ledger
    this.#executor = deps.executor
    this.#outputSink = deps.outputSink
    this.#outbox = deps.outbox
    this.#effectExecutor = deps.effectExecutor
    this.#beforeDispatch = deps.beforeDispatch
    this.#onSettled = deps.onSettled
    this.#onUnledgeredProgress = deps.onUnledgeredProgress
    this.#ledgerIdForRun = deps.ledgerIdForRun
    this.#terminalForRun = deps.terminalForRun
    this.#readOutboxBody = deps.readOutboxBody
  }

  #readOutboxBody?: RemoteDispatcherDependencies['readOutboxBody']

  /**
   * B1: the request lives in the outbox row. An inline body is the detail itself; an external one is
   * read from the body store. A row whose payload cannot be read is not dispatched — the caller fails
   * it by name, because guessing a prompt is worse than admitting the row is unreadable.
   */
  #outboxDetail(payloadJson: string, readBody?: RemoteDispatcherDependencies['readOutboxBody']): string | undefined {
    let payload: { body?: { storage?: string; sha256?: string; bytes?: number; inline?: string } }
    try { payload = JSON.parse(payloadJson) as typeof payload } catch { return undefined }
    const body = payload.body
    if (!body || typeof body.sha256 !== 'string' || typeof body.bytes !== 'number') return undefined
    if (body.storage === 'inline') return typeof body.inline === 'string' ? body.inline : undefined
    return readBody?.({ storage: 'external', sha256: body.sha256, bytes: body.bytes })
  }

  /** The ledger's key for a canonical run id. Identity when no mapping is configured or readable. */
  #ledgerKey(runId: string): string {
    if (!this.#ledgerIdForRun) return runId
    try { return this.#ledgerIdForRun(runId) } catch { return runId }
  }

  dispose(): void {
    this.#disposed = true
    this.#unreadRefusals.clear()
    this.#retryDeadlines.clear()
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer)
      this.#retryTimer = null
    }
  }

  #scheduleRetry(delayMs: number): void {
    if (this.#disposed) return
    const at = Date.now() + Math.max(10, delayMs)
    this.#retryDeadlines.add(at)
    this.#armRetry(at)
  }

  #armRetry(at: number): void {
    if (at >= this.#retryAt || this.#disposed) return
    if (this.#retryTimer) clearTimeout(this.#retryTimer)
    this.#retryAt = at
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null
      this.#retryAt = Infinity
      const now = Date.now()
      let next = Infinity
      for (const due of this.#retryDeadlines) {
        if (due <= now) this.#retryDeadlines.delete(due)
        else next = Math.min(next, due)
      }
      this.#armRetry(next)
      if (!this.#disposed) this.pump()
    }, Math.max(1, at - Date.now()))
    this.#retryTimer.unref?.()
  }

  /** Clears backoffs so a "conditions changed" pump sees rows it deferred earlier. */
  wake(): void {
    this.#outbox?.wake?.()
  }

  // Dispatch every intent still awaiting its first dispatch, exactly once.
  // Returns the runIds newly dispatched by this call. Safe to call repeatedly
  // (e.g. after each recordIntent and once at startup for crash recovery).
  pump(): string[] {
    if (this.#disposed) return []
    if (this.#outbox) return this.#pumpOutbox()
    const started: string[] = []
    let nextRetryMs: number | undefined
    for (const intent of this.#ledger.recordedIntents()) {
      if (this.#inflight.has(intent.runId)) continue
      if (this.#beforeDispatch) {
        const gate = this.#beforeDispatch(intent.runId, intent.detail)
        if (!gate.ok) {
          if (gate.action === 'fail') {
            try {
              if (gate.reason === 'pending_expired' || gate.reason === 'stop_requested') {
                this.#ledger.markCancelled(intent.runId)
              } else {
                this.#ledger.markFailed(intent.runId, gate.detail ?? gate.reason)
              }
            } catch { /* already terminal */ }
          } else if (gate.retryAfterMs !== undefined) {
            nextRetryMs = nextRetryMs === undefined ? gate.retryAfterMs : Math.min(nextRetryMs, gate.retryAfterMs)
          }
          continue
        }
      }
      // The durable transition is the fence. If another pump already advanced
      // this run, markDispatched throws and we skip without invoking anything.
      try {
        this.#ledger.markDispatched(intent.runId)
      } catch {
        continue
      }
      this.#inflight.add(intent.runId)
      started.push(intent.runId)
      this.#run(intent.runId, intent.detail)
    }
    if (nextRetryMs !== undefined) this.#scheduleRetry(nextRetryMs)
    return started
  }

  #failDisposition({ runId, reason }: RefusedStart): 'cancelled' | 'failed' | 'none' | 'unavailable' {
    let terminal: AuthorityTerminalLifecycle | undefined
    if (this.#terminalForRun) {
      try {
        terminal = this.#terminalForRun(runId)
      } catch {
        return 'unavailable'
      }
    }
    if (terminal === 'cancelled') return 'cancelled'
    if (terminal === 'failed') return reason === 'illegal_transition' ? 'none' : 'failed'
    if (terminal !== undefined) return 'none'
    if (this.#terminalForRun) {
      return reason === 'invalid_target' ? 'failed' : 'none'
    }
    if (reason === 'pending_expired' || reason === 'stop_requested') return 'cancelled'
    if (reason === 'illegal_transition') return 'none'
    return 'failed'
  }

  #voidExpired(outbox: RemoteDispatcherOutbox, effectId: string): boolean {
    try {
      if (outbox.voidExpired(effectId, Date.now())) return true
    } catch { /* An unavailable store leaves expiry unconfirmed. */ }
    this.#scheduleRetry(100)
    return false
  }

  #reconcileRefusal(outbox: RemoteDispatcherOutbox, refusal: RefusedStart): void {
    const { effectId, ledgerRunId, expired, reason, detail } = refusal
    const disposition = this.#failDisposition(refusal)
    if (disposition === 'unavailable') {
      // Admission can already have cancelled the run and voided its start. Retry only the
      // terminal read. The daemon rebuilds the ledger from the authority on restart.
      const now = Date.now()
      const previous = this.#unreadRefusals.get(effectId)
      if (!previous || previous.retryAt <= now) {
        // Match the outbox backoff ceiling if the authority stays unavailable.
        const delayMs = previous ? Math.min(previous.delayMs * 2, 30_000) : 100
        this.#unreadRefusals.set(effectId, { refusal, retryAt: now + delayMs, delayMs })
        this.#scheduleRetry(delayMs)
      }
      return
    }
    this.#unreadRefusals.delete(effectId)
    if (expired) {
      if (disposition === 'cancelled') {
        // A queued run's cancellation event may have voided this row in the same transaction.
        if (!this.#voidExpired(outbox, effectId) && !this.#terminalForRun) return
      } else {
        try {
          if (!outbox.failExpired(effectId, Date.now(), detail ?? reason)) return
        } catch {
          this.#scheduleRetry(100)
          return
        }
      }
    }
    try {
      if (disposition === 'cancelled') this.#ledger.markCancelled(ledgerRunId)
      else if (disposition === 'failed') this.#ledger.markFailed(ledgerRunId, detail ?? reason)
    } catch { /* already terminal */ }
  }

  #cancelExpiredRuns(
    outbox: RemoteDispatcherOutbox,
    rows: Array<{ effectId: string; runId: string | null }>
  ): number | undefined {
    let retryAfterMs: number | undefined
    const retryLater = (delayMs: number): void => {
      retryAfterMs = retryAfterMs === undefined ? delayMs : Math.min(retryAfterMs, delayMs)
    }
    for (const row of rows) {
      if (!row.runId) {
        this.#voidExpired(outbox, row.effectId)
        continue
      }
      let gate: ReturnType<NonNullable<RemoteDispatcherDependencies['beforeDispatch']>>
      try {
        gate = this.#beforeDispatch?.(row.runId, undefined) ?? { ok: false, action: 'fail', reason: 'pending_expired' }
      } catch {
        retryLater(100)
        continue
      }
      // `ok` admits a dispatch; it is not evidence the authority recorded a cancellation.
      if (gate.ok) {
        retryLater(100)
        continue
      }
      if (gate.action === 'requeue') {
        retryLater(gate.retryAfterMs ?? 100)
        continue
      }
      this.#reconcileRefusal(outbox, {
        ...gate, effectId: row.effectId, runId: row.runId, ledgerRunId: this.#ledgerKey(row.runId), expired: true
      })
    }
    return retryAfterMs
  }

  /**
   * B1: claims effects from the durable outbox. The claim itself is the exactly-once fence, and the
   * row carries the request; this replaces the "scan every recorded intent" loop.
   */
  #pumpOutbox(): string[] {
    const started: string[] = []
    const outbox = this.#outbox!
    const seenExpired = new Set<string>()
    for (const { refusal } of this.#unreadRefusals.values()) {
      if (refusal.expired) seenExpired.add(refusal.effectId)
      this.#reconcileRefusal(outbox, refusal)
    }
    for (let i = 0; i < 32; i += 1) {
      const { expired, effect } = outbox.claim(this.#leaseOwner, Date.now())
      const freshExpired = expired.filter((row) => !seenExpired.has(row.effectId))
      for (const row of freshExpired) seenExpired.add(row.effectId)
      const expiredRetry = this.#cancelExpiredRuns(outbox, freshExpired)
      if (expiredRetry !== undefined) this.#scheduleRetry(expiredRetry)
      if (!effect) break
      if (effect.kind !== 'provider.run.start') {
        this.#runNonStartEffect(outbox, effect)
        continue
      }
      if (!effect.runId) {
        // A run-start effect without a run cannot be executed; park it instead of leaking a lease.
        outbox.fail(effect.effectId, this.#leaseOwner, Date.now(), 'run_start_without_run')
        continue
      }
      const runId = effect.runId
      if (this.#inflight.has(runId)) {
        outbox.retry(effect.effectId, this.#leaseOwner, Date.now(), 'already_inflight')
        continue
      }
      const ledgerRunId = this.#ledgerKey(runId)
      // B1: the claimed row is the only source of the request. A missing body is an explicit failure;
      // consulting the ledger here would restore the second source that can disagree with the outbox.
      const detail = this.#outboxDetail(effect.payload, this.#readOutboxBody)
      if (detail === undefined) {
        outbox.fail(effect.effectId, this.#leaseOwner, Date.now(), 'outbox_request_unreadable')
        continue
      }
      if (this.#beforeDispatch) {
        // R6: the row is already claimed here. A throwing authority used to escape pump() and leave
        // the claim `running` under a lease nothing would ever settle, so the intent vanished.
        let gate: ReturnType<NonNullable<RemoteDispatcherDependencies['beforeDispatch']>>
        try {
          gate = this.#beforeDispatch(runId, detail)
        } catch {
          // A failed admission check has made no decision. Do not spend the effect's retry budget
          // while the authority is unable to record a terminal outcome.
          const delay = 100
          outbox.defer(effect.effectId, this.#leaseOwner, 'before_dispatch_failed', Date.now(), delay)
          this.#scheduleRetry(delay)
          continue
        }
        if (!gate.ok) {
          if (gate.action === 'fail') {
            outbox.fail(effect.effectId, this.#leaseOwner, Date.now(), gate.reason)
            this.#reconcileRefusal(outbox, { ...gate, effectId: effect.effectId, runId, ledgerRunId, expired: false })
            continue
          }
          // A held gate is not a failure, so it must not consume the attempt budget. The backoff
          // also keeps this row from being the head of every other session's queue.
          const retryAfterMs = gate.retryAfterMs ?? 100
          outbox.defer(effect.effectId, this.#leaseOwner, gate.reason, Date.now(), retryAfterMs)
          this.#scheduleRetry(retryAfterMs)
          continue
        }
      }
      // B1: the outbox claim is the exactly-once fence. The ledger is a downstream mirror: it is
      // told what happened, but it cannot veto a dispatch the authority already recorded. Keeping it
      // as the second fence is what left a queued entry `dispatched` forever when the two disagreed.
      try { this.#ledger.markDispatched(ledgerRunId) } catch { /* mirror only, never a veto */ }
      this.#inflight.add(runId)
      started.push(runId)
      this.#run(runId, detail, ledgerRunId, {
        accepted: () => { outbox.succeed(effect.effectId, this.#leaseOwner, Date.now()) },
        failed: (reason) => { outbox.fail(effect.effectId, this.#leaseOwner, Date.now(), reason) }
      })
    }
    return started
  }

  /**
   * B1: stop/answer/writeback effects never mark a run dispatched. Their outcome is the worker's,
   * and an unhandled kind fails loudly instead of retrying forever.
   */
  #runNonStartEffect(
    outbox: RemoteDispatcherOutbox,
    effect: { effectId: string; kind: string; runId: string | null; payload: string; attempts: number; causationSeq?: number }
  ): void {
    const outcome = this.#effectExecutor?.(effect) ?? 'failed'
    if (typeof (outcome as Promise<RemoteEffectOutcome>).then === 'function') {
      // The claim is already held, so the row cannot be picked up twice while this settles.
      void (outcome as Promise<RemoteEffectOutcome>).then(
        (settled) => this.#settleEffect(outbox, effect, settled),
        () => this.#settleEffect(outbox, effect, 'failed')
      )
      return
    }
    this.#settleEffect(outbox, effect, outcome as RemoteEffectOutcome)
  }

  #settleEffect(
    outbox: RemoteDispatcherOutbox,
    effect: { effectId: string; kind: string },
    outcome: RemoteEffectOutcome
  ): void {
    if (this.#disposed) return
    settleEffectRow(outbox, effect, outcome, {
      leaseOwner: this.#leaseOwner,
      hasExecutor: this.#effectExecutor !== undefined,
      scheduleRetry: (delayMs) => this.#scheduleRetry(delayMs)
    })
  }

  #run(
    runId: string,
    detail?: string,
    ledgerRunId = runId,
    admission?: { accepted(): void; failed(reason: string): void }
  ): void {
    const progress = (mark?: string): void => {
      if (mark === undefined) return
      // Best-effort progress: never fail execution because a marker could not
      // be recorded, but never fabricate one either.
      let ledgerState: RunLifecycle | undefined
      try { ledgerState = this.#ledger.runState(ledgerRunId) } catch { ledgerState = undefined }
      if (ledgerState === undefined) {
        try { this.#onUnledgeredProgress?.(runId, mark) } catch { /* observation only */ }
        return
      }
      try { this.#ledger.markProgress(ledgerRunId, mark) } catch { /* run already terminal */ }
    }
    let outputCaptureFailed = false
    const markOutputCaptureFailed = (): void => {
      if (outputCaptureFailed) return
      outputCaptureFailed = true
      progress('output_capture_failed')
    }
    const output = (chunk: { kind: 'output' | 'reasoning' | 'tool' | 'tool_result'; text: string }): void => {
      // Output persistence must never fail the Agent, but the durable lifecycle must expose
      // the first evidence gap instead of letting consumers infer that a partial stream is complete.
      try { this.#outputSink?.append(runId, chunk) } catch { markOutputCaptureFailed() }
    }
    const flushOutput = async (): Promise<void> => {
      try { await this.#outputSink?.flush?.(runId) } catch { markOutputCaptureFailed() }
    }
    // Invoke synchronously so the dispatch is observably in flight when pump()
    // returns; a synchronous throw is mapped to failure like a rejection.
    let pending: Promise<RemoteExecutionOutcome>
    recordRunStage(runId, 'dispatch')
    let providerAccepted = false
    const accepted = (): void => {
      if (providerAccepted) return
      providerAccepted = true
      admission?.accepted()
    }
    const failAdmission = (reason: string): void => {
      if (!providerAccepted) admission?.failed(reason)
    }
    try {
      pending = this.#executor.execute({ runId, detail, progress, output, accepted })
    } catch (error) {
      const detail = String((error as Error)?.message ?? error).slice(0, 4096)
      failAdmission(detail || 'provider_start_failed')
      void flushOutput().finally(() => { this.#settle(runId, ledgerRunId, 'failed', detail) })
      return
    }
    void Promise.resolve(pending).then(
      async (outcome) => {
        failAdmission('provider_start_not_accepted')
        await flushOutput()
        this.#settle(runId, ledgerRunId, outcome ?? 'settled')
      },
      async (error) => {
        const detail = String((error as Error)?.message ?? error).slice(0, 4096)
        failAdmission(detail || 'provider_start_failed')
        await flushOutput()
        this.#settle(runId, ledgerRunId, 'failed', detail)
      }
    )
  }

  #settle(runId: string, ledgerRunId: string, lifecycle: TerminalRunLifecycle, detail?: string): void {
    this.#inflight.delete(runId)
    try {
      this.#onSettled?.(runId, lifecycle, detail)
    } catch { /* preserve ledger update */ }
    try {
      // The v2 Desktop watch maps the H1 cancellation event to a failed run.
      // Keep the existing settlement and status progress marker on that wire.
      if (lifecycle === 'failed') this.#ledger.markFailed(ledgerRunId, detail)
      else this.#ledger.markSettled(ledgerRunId)
    } catch { /* already terminal (e.g. cancelled by the host) */ }
  }

  // Drain to quiescence for deterministic tests/shutdown ordering.
  async idle(): Promise<void> {
    while (this.#inflight.size > 0) await new Promise((resolve) => setTimeout(resolve, 0))
  }
}
