/**
 * C1/G1/G4: one implementation of a Provider session's lifetime, shared by every Provider. A pool
 * keeps the transport-specific details (how to open, how to close, how a turn is sent); the registry
 * decides reuse, idle release, the background hold, and what gets recorded. That is why "reused" and
 * "released because idle" mean the same thing on every Provider and why a release can name the
 * generation it belongs to.
 */
export type ProviderSessionReleaseReason =
  | 'idle'
  | 'replaced'
  | 'error'
  | 'shutdown'
  | 'background_expired'

/**
 * G4: how a background job holds its session. A job that ends with the process (a child command, the
 * listening server the agent started — the session process owns it) is never expired: closing the
 * session would kill it. A job that outlives the process is expired four hours after the last
 * Provider activity.
 */
export interface ProviderBackgroundHold {
  /** The work dies with the process, so the four-hour limit cannot apply to it. */
  endsWithProcess?: boolean
}

export interface ProviderSessionOpenRecord {
  key: string
  provider: string
  /** The Provider's own id for this session, when the pool already knows it. */
  sessionId: string
  at: number
  /** G1: releases name the generation they were opened for, so a late one cannot stop a successor. */
  generation: number
}

export interface ProviderSessionNativeRecord extends ProviderSessionOpenRecord {
  nativeSessionId: string
}

export interface ProviderSessionReleaseRecord extends ProviderSessionOpenRecord {
  reason: ProviderSessionReleaseReason
  /** Live orchestration credential key when no other entry in this registry still holds it. */
  orchestrationKey?: string
}

/** G5: a session that ended while it still owed the conversation a background result. */
export interface ProviderBackgroundLostRecord extends ProviderSessionReleaseRecord {
  taskIds: string[]
}

/** The stored facts a Provider session reports, in one shape for every Provider. */
export interface ProviderSessionLifecycle {
  onOpened?: (record: ProviderSessionOpenRecord) => void
  onNativeSessionId?: (record: ProviderSessionNativeRecord) => void
  onReleased?: (record: ProviderSessionReleaseRecord) => void
  /** G5: the process ended, so the background promises it was watching can never report. */
  onBackgroundLost?: (record: ProviderBackgroundLostRecord) => void
}

/** What an idle probe may use; a newer activity invalidates its answer. */
export interface ProviderIdleLease {
  key: string
  generation: number
  activity: number
  sessionId: string
  resumable: boolean
  idleWindowMs: number
  now: number
}

/** `active` protects, `idle` allows release, `unknown` retries, `disabled` means never probed. */
export type ProviderIdleDecision = 'active' | 'idle' | 'unknown' | 'disabled'

export interface ProviderSessionRegistryOptions {
  /** Provider id written next to every record. */
  provider: string
  /** G4: whether releasing this Provider's process keeps the conversation reachable. */
  resumable?: boolean
  /** G4: idle window for a session that can still be resumed by its native id. */
  resumableIdleMs?: number
  /** G4: idle window for a session that cannot be resumed and would come back as a summary. */
  noResumeIdleMs?: number
  /** G4: how long a background job that survives the process keeps its session. */
  maxBackgroundHoldMs?: number
  /**
   * Optional asynchronous idle confirmation. It runs only when the Provider holds no known
   * background work; a timeout or error is `unknown`, never `idle`.
   */
  idleConfirm?: (lease: ProviderIdleLease) => Promise<ProviderIdleDecision>
  now?: () => number
  lifecycle?: ProviderSessionLifecycle
}

export interface RegistrySession<T> {
  readonly key: string
  readonly value: T
  /**
   * The Provider's own id for this session. A pool that learns it later (`noteNativeSessionId`)
   * replaces the placeholder it opened with, so a release record names the id the Provider — and
   * every table keyed by it — actually uses.
   */
  sessionId: string
  readonly generation: number
  readonly openedAt: number
  busy: boolean
  /** G4: whether releasing this process keeps the conversation reachable. */
  resumable: boolean
  backgroundTasks: number
  /** G5: which tasks the session still owes, so a release can name them. */
  backgroundTaskIds: string[]
  backgroundHolds: ProviderBackgroundHold
  /** Last Provider activity: a turn started, ended, or a background job reported progress. */
  lastActivityAt: number
  /** Monotonic within one open; a probe that straddles any activity change is discarded. */
  activity: number
  idleTimer?: ReturnType<typeof setTimeout>
  /** Live getter for the orchestration credential key bound to this process. */
  orchestrationReleaseKey?: () => string
  readonly close: () => Promise<void> | void
}

export interface OpenedSession<T> {
  value: T
  sessionId: string
  close: () => Promise<void> | void
  /** Live getter for the orchestration credential key to revoke when this process exits. */
  orchestrationReleaseKey?: () => string
}

export const SESSION_IDLE_RESUMABLE_MS = 2 * 60_000
export const SESSION_IDLE_NO_RESUME_MS = 30 * 60_000
export const SESSION_BACKGROUND_HOLD_MS = 4 * 3_600_000

export class ProviderSessionRegistry<T> {
  readonly #entries = new Map<string, RegistrySession<T>>()
  readonly #resumableIdleMs: number
  readonly #noResumeIdleMs: number
  readonly #maxBackgroundHoldMs: number
  readonly #resumable: boolean
  readonly #now: () => number
  readonly #provider: string
  readonly #lifecycle: ProviderSessionLifecycle
  readonly #idleConfirm?: (lease: ProviderIdleLease) => Promise<ProviderIdleDecision>
  #generation = 0

  constructor(options: ProviderSessionRegistryOptions) {
    this.#resumableIdleMs = Math.max(1, options.resumableIdleMs ?? SESSION_IDLE_RESUMABLE_MS)
    this.#noResumeIdleMs = Math.max(1, options.noResumeIdleMs ?? SESSION_IDLE_NO_RESUME_MS)
    this.#maxBackgroundHoldMs = Math.max(0, options.maxBackgroundHoldMs ?? SESSION_BACKGROUND_HOLD_MS)
    this.#resumable = options.resumable ?? true
    this.#now = options.now ?? Date.now
    this.#provider = options.provider
    this.#lifecycle = options.lifecycle ?? {}
    this.#idleConfirm = options.idleConfirm
  }

  get provider(): string {
    return this.#provider
  }

  /** R14: an alias is the same process under a second key, so only distinct entries count. */
  get size(): number {
    return new Set(this.#entries.values()).size
  }

  get(key: string): RegistrySession<T> | undefined {
    return this.#entries.get(key)
  }

  entries(): RegistrySession<T>[] {
    return [...new Set(this.#entries.values())]
  }

  /** Records a session another layer already opened. The caller owns the first turn. */
  adopt(key: string, opened: OpenedSession<T>): RegistrySession<T> {
    this.#generation += 1
    const at = this.#now()
    const entry: RegistrySession<T> = {
      key,
      value: opened.value,
      sessionId: opened.sessionId,
      generation: this.#generation,
      openedAt: at,
      busy: true,
      resumable: this.#resumable,
      backgroundTasks: 0,
      backgroundTaskIds: [],
      backgroundHolds: {},
      lastActivityAt: at,
      activity: 0,
      ...(opened.orchestrationReleaseKey ? { orchestrationReleaseKey: opened.orchestrationReleaseKey } : {}),
      close: opened.close
    }
    this.#entries.set(key, entry)
    this.#lifecycle.onOpened?.({
      key, provider: this.#provider, sessionId: entry.sessionId, at, generation: entry.generation
    })
    return entry
  }

  /** Marks the turn running. Idempotent: a second turn on the same process does not reopen it. */
  begin(entry: RegistrySession<T>): void {
    if (this.#entries.get(entry.key) !== entry) return
    entry.busy = true
    entry.lastActivityAt = this.#now()
    entry.activity += 1
    this.#clearIdle(entry)
  }

  /**
   * Marks the turn finished. `reusable: false` releases the process immediately. `resumable` says
   * whether this turn's native session can be continued after a release: a run that never got a
   * native id cannot, so it is kept for the long window instead of losing the conversation.
   */
  async settle(
    entry: RegistrySession<T>,
    options: { reusable: boolean; keepForBackground?: boolean; resumable?: boolean; idleMs?: number }
  ): Promise<void> {
    if (this.#entries.get(entry.key) !== entry) return
    entry.busy = false
    entry.lastActivityAt = this.#now()
    entry.activity += 1
    if (options.resumable !== undefined) entry.resumable = options.resumable
    if (options.keepForBackground) entry.backgroundTasks = Math.max(1, entry.backgroundTasks)
    if (!options.reusable) {
      await this.release(entry.key, 'error', entry.generation)
      return
    }
    this.#scheduleIdle(entry, options.idleMs)
  }

  /**
   * G5: the tasks the session is still responsible for. An empty list hands the responsibility back,
   * because the watcher that would have reported them is gone.
   */
  noteBackgroundTasks(entry: RegistrySession<T>, taskIds: readonly string[], hold: ProviderBackgroundHold = {}): void {
    if (this.#entries.get(entry.key) !== entry) return
    entry.backgroundTaskIds = taskIds.length > 0 ? [...taskIds] : []
    entry.backgroundTasks = entry.backgroundTaskIds.length
    entry.backgroundHolds = entry.backgroundTasks > 0 ? { ...entry.backgroundHolds, ...hold } : {}
    entry.lastActivityAt = this.#now()
    entry.activity += 1
    if (entry.backgroundTasks > 0) this.#clearIdle(entry)
    // Provider activity restarts the four-hour budget, so the timer is re-armed either way.
    if (!entry.busy) this.#scheduleIdle(entry)
  }

  /** Records the Provider's own session id once the turn established it. */
  noteNativeSessionId(entry: RegistrySession<T>, nativeSessionId: string): void {
    if (this.#entries.get(entry.key) !== entry) return
    entry.sessionId = nativeSessionId
    entry.lastActivityAt = this.#now()
    entry.activity += 1
    this.#lifecycle.onNativeSessionId?.({
      key: entry.key,
      provider: this.#provider,
      sessionId: entry.sessionId,
      nativeSessionId,
      at: entry.lastActivityAt,
      generation: entry.generation
    })
  }

  /**
   * Registers a second key for a live session. A turn that opened a fresh native session is later
   * resumed by that native id, which derives a different key; the alias makes the second turn reuse
   * the process it already owns instead of spawning another one.
   */
  alias(fromKey: string, toKey: string): boolean {
    const entry = this.#entries.get(fromKey)
    if (!entry || this.#entries.has(toKey)) return false
    this.#entries.set(toKey, entry)
    return true
  }

  /**
   * G1: `generation` names the open this release belongs to. A release derived from an older open
   * (a timer or an exit event that arrived late) must not stop the session that replaced it.
   */
  async release(key: string, reason: ProviderSessionReleaseReason, generation?: number): Promise<void> {
    const entry = this.#entries.get(key)
    if (!entry) return
    if (generation !== undefined && generation !== entry.generation) return
    // Drop every key (including aliases) that points at this session before closing it.
    for (const [candidate, other] of [...this.#entries]) {
      if (other === entry) this.#entries.delete(candidate)
    }
    this.#clearIdle(entry)
    // G5: the promises this process was watching go with it. The record names them, so the owning
    // conversation can be told in its own words instead of waiting for a report that cannot come.
    if (entry.backgroundTaskIds.length > 0) {
      this.#lifecycle.onBackgroundLost?.({
        key,
        provider: this.#provider,
        sessionId: entry.sessionId,
        reason,
        at: this.#now(),
        generation: entry.generation,
        taskIds: [...entry.backgroundTaskIds]
      })
    }
    const rawOrchestrationKey = entry.orchestrationReleaseKey?.()
    const heldElsewhere = rawOrchestrationKey !== undefined &&
      [...new Set(this.#entries.values())].some((other) => other.orchestrationReleaseKey?.() === rawOrchestrationKey)
    const orchestrationKey = heldElsewhere ? undefined : rawOrchestrationKey
    this.#lifecycle.onReleased?.({
      key,
      provider: this.#provider,
      sessionId: entry.sessionId,
      reason,
      at: this.#now(),
      generation: entry.generation,
      ...(orchestrationKey ? { orchestrationKey } : {})
    })
    try {
      await entry.close()
    } catch {
      // A failed close must not resurrect a released session.
    }
  }

  async closeAll(reason: ProviderSessionReleaseReason = 'shutdown'): Promise<void> {
    await Promise.all(this.entries().map((entry) => this.release(entry.key, reason, entry.generation)))
  }

  #clearIdle(entry: RegistrySession<T>): void {
    if (!entry.idleTimer) return
    clearTimeout(entry.idleTimer)
    entry.idleTimer = undefined
  }

  #idleWindowMs(entry: RegistrySession<T>): number {
    return entry.resumable ? this.#resumableIdleMs : this.#noResumeIdleMs
  }

  #scheduleIdle(entry: RegistrySession<T>, idleOverrideMs?: number): void {
    this.#clearIdle(entry)
    const pinned = entry.backgroundTasks > 0 && entry.backgroundHolds.endsWithProcess === true
    // G4: an idle thread is unbound from a process that is only kept for background work, so the
    // shared session no longer holds a key whose turn already ended.
    if (!entry.busy && entry.backgroundTasks > 0) this.#detachIdleAliases(entry)
    const releaseReason: ProviderSessionReleaseReason = pinned || entry.backgroundTasks === 0
      ? 'idle'
      : 'background_expired'
    const idleWindow = Math.max(1, idleOverrideMs ?? this.#idleWindowMs(entry))
    // `Infinity` is the explicit "never auto-recycle" policy. It disables only idle expiry:
    // exit, invalidation, credential revocation, a user stop and process failure still release.
    if (!Number.isFinite(idleWindow)) return
    const delay = pinned
      ? idleWindow
      : entry.backgroundTasks > 0
        ? Math.max(1, entry.lastActivityAt + this.#maxBackgroundHoldMs - this.#now())
        : idleWindow
    const timer = setTimeout(() => { void this.#expire(entry, releaseReason, pinned, idleWindow) }, delay)
    timer.unref?.()
    entry.idleTimer = timer
  }

  /**
   * The timer only proposes a release. A Provider that can answer "is anything in memory still
   * active?" gets the final word, and its answer is void if any activity happened while it was
   * in flight. Without that confirmation ordinary idle policy applies.
   */
  async #expire(entry: RegistrySession<T>, releaseReason: ProviderSessionReleaseReason, pinned: boolean, idleWindow: number): Promise<void> {
    if (this.#entries.get(entry.key) !== entry || entry.busy) return
    // Pinned work ends with the process, so the decision is re-made instead of expiring it.
    if (pinned && entry.backgroundTasks > 0) {
      this.#scheduleIdle(entry)
      return
    }
    if (!this.#idleConfirm || entry.backgroundTasks > 0) {
      await this.release(entry.key, releaseReason, entry.generation)
      return
    }
    const lease: ProviderIdleLease = {
      key: entry.key, generation: entry.generation, activity: entry.activity,
      sessionId: entry.sessionId, resumable: entry.resumable, idleWindowMs: idleWindow, now: this.#now()
    }
    let decision: ProviderIdleDecision
    try {
      decision = await this.#idleConfirm(lease)
    } catch {
      decision = 'unknown'
    }
    // Re-check every condition in the same serial decision: a turn or a task may have started
    // while the probe was waiting, and that newer activity outranks the stale answer.
    if (this.#entries.get(entry.key) !== entry || entry.generation !== lease.generation ||
      entry.activity !== lease.activity || entry.busy) {
      if (this.#entries.get(entry.key) === entry && !entry.busy) this.#scheduleIdle(entry)
      return
    }
    if (decision === 'active') {
      // Keep the process, but do not invent a task, a count or a wake for it.
      this.#scheduleIdle(entry)
      return
    }
    if (decision === 'unknown') {
      this.#scheduleIdle(entry, 60_000)
      return
    }
    await this.release(entry.key, releaseReason, entry.generation)
  }

  #detachIdleAliases(entry: RegistrySession<T>): void {
    for (const [candidate, other] of [...this.#entries]) {
      if (other === entry && candidate !== entry.key) this.#entries.delete(candidate)
    }
  }
}