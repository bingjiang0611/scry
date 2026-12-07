export type ProviderSessionReleaseReason =
  | 'idle'
  | 'replaced'
  | 'error'
  | 'shutdown'
  | 'background_expired'

/**
 * G4: how a background job holds its session. A job that ends with the process (a child command, an
 * agent-started server) is never expired: closing the session would kill it, so waiting costs only
 * memory. A job that outlives the process is expired four hours after the last Provider activity.
 */
export interface ProviderBackgroundHold {
  /** The work dies with the process, so the four-hour limit cannot apply to it. */
  endsWithProcess?: boolean
  /** A listening server the agent started; the session process owns it. */
  agentListener?: boolean
}

export interface ProviderSessionHostOptions {
  /** G4: idle window for a session that can still be resumed by its native id. */
  resumableIdleMs?: number
  /** G4: idle window for a session that cannot be resumed and comes back as a summary. */
  noResumeIdleMs?: number
  /** G4: how long a background job that survives the process keeps its session. */
  maxBackgroundHoldMs?: number
  /** G4: whether this Provider's session can be resumed after release. */
  resumable?: boolean
  now?: () => number
  /** Identity written next to the session row; every adapter reports its own Provider id. */
  provider?: string
  onOpened?: (record: ProviderSessionOpenRecord) => void
  onNativeSessionId?: (record: ProviderSessionNativeRecord) => void
  onReleased?: (record: ProviderSessionReleaseRecord) => void
}

export interface ProviderSessionOpenRecord {
  key: string
  provider: string
  at: number
  /** G1: releases name the generation they were opened for, so a late one cannot stop a successor. */
  generation: number
}

export interface ProviderSessionNativeRecord extends ProviderSessionOpenRecord {
  nativeSessionId: string
}

export interface ProviderSessionReleaseRecord extends ProviderSessionOpenRecord {
  reason: ProviderSessionReleaseReason
}

interface Entry<T> {
  key: string
  value: T
  sessionId: string
  generation: number
  busy: boolean
  /** G4: whether releasing this process keeps the conversation reachable. */
  resumable: boolean
  backgroundTasks: number
  backgroundHolds: ProviderBackgroundHold
  openedAt: number
  /** Last Provider activity: a turn started, ended, or a background job reported progress. */
  lastActivityAt: number
  idleTimer?: ReturnType<typeof setTimeout>
  close: () => Promise<void> | void
}

/** G4: align with the baseline: two minutes when the session can resume, thirty when it cannot. */
export const SESSION_IDLE_RESUMABLE_MS = 2 * 60_000
export const SESSION_IDLE_NO_RESUME_MS = 30 * 60_000
/** G4: the four-hour hold counts from the last Provider activity, not from the task appearing. */
export const SESSION_BACKGROUND_HOLD_MS = 4 * 3_600_000

/**
 * C1/G1/G4: the Provider session lifetime, one implementation for every Provider. A session is
 * reused while its key matches, released when idle (two minutes if it can resume, thirty if not),
 * kept while background work runs, and never evicted to make room: there is no global cap.
 */
export class ProviderSessionHost<T> {
  readonly #entries = new Map<string, Entry<T>>()
  readonly #resumableIdleMs: number
  readonly #noResumeIdleMs: number
  readonly #maxBackgroundHoldMs: number
  readonly #resumable: boolean
  readonly #now: () => number
  readonly #provider: string
  readonly #onOpened?: (record: ProviderSessionOpenRecord) => void
  readonly #onNativeSessionId?: (record: ProviderSessionNativeRecord) => void
  readonly #onReleased?: (record: ProviderSessionReleaseRecord) => void
  // Opening keys reserve their slot before open() yields; aliases share the entry's waiters.
  readonly #opening = new Set<string>()
  readonly #waiters = new Map<string | Entry<T>, Set<() => void>>()
  #generation = 0

  constructor(options: ProviderSessionHostOptions = {}) {
    this.#resumableIdleMs = Math.max(1, options.resumableIdleMs ?? SESSION_IDLE_RESUMABLE_MS)
    this.#noResumeIdleMs = Math.max(1, options.noResumeIdleMs ?? SESSION_IDLE_NO_RESUME_MS)
    this.#maxBackgroundHoldMs = Math.max(0, options.maxBackgroundHoldMs ?? SESSION_BACKGROUND_HOLD_MS)
    this.#resumable = options.resumable ?? true
    this.#now = options.now ?? Date.now
    this.#provider = options.provider ?? 'unknown'
    this.#onOpened = options.onOpened
    this.#onNativeSessionId = options.onNativeSessionId
    this.#onReleased = options.onReleased
  }

  get size(): number {
    return this.#liveSessions()
  }

  /** R14: an alias is the same process under a second key, so only distinct entries count. */
  #liveSessions(): number {
    return new Set(this.#entries.values()).size
  }

  /**
   * Reuses a live session for `key`, or opens one. A busy session is waited for, never closed:
   * closing it would kill a turn another conversation is still running (R4).
   */
  async acquire(
    key: string,
    open: () => Promise<{ value: T; sessionId: string; close: () => Promise<void> | void }>,
    isClosed?: (entry: { value: T; sessionId: string }) => boolean,
    signal?: AbortSignal
  ): Promise<{ value: T; sessionId: string; reused: boolean; generation: number }> {
    for (;;) {
      signal?.throwIfAborted()
      const existing = this.#entries.get(key)
      if (existing) {
        if (isClosed?.(existing)) {
          await this.release(key, 'error', existing.generation)
        } else if (existing.busy) {
          await this.#waitForIdle(existing, signal)
        } else {
          existing.busy = true
          existing.lastActivityAt = this.#now()
          this.#clearIdle(existing)
          return {
            value: existing.value,
            sessionId: existing.sessionId,
            reused: true,
            generation: existing.generation
          }
        }
        continue
      }
      if (this.#opening.has(key)) {
        await this.#waitForIdle(key, signal)
        continue
      }
      this.#opening.add(key)
      try {
        const opened = await open()
        if (signal?.aborted) {
          await Promise.resolve().then(opened.close).catch(() => undefined)
          signal.throwIfAborted()
        }
        this.#generation += 1
        const entry: Entry<T> = {
          key,
          value: opened.value,
          sessionId: opened.sessionId,
          generation: this.#generation,
          busy: true,
          resumable: this.#resumable,
          backgroundTasks: 0,
          backgroundHolds: {},
          openedAt: this.#now(),
          lastActivityAt: this.#now(),
          close: opened.close
        }
        this.#entries.set(key, entry)
        this.#onOpened?.({ key, provider: this.#provider, at: entry.openedAt, generation: entry.generation })
        return { value: entry.value, sessionId: entry.sessionId, reused: false, generation: entry.generation }
      } finally {
        this.#opening.delete(key)
        this.#wakeWaiters(key)
      }
    }
  }

  /**
   * Registers a second key for a live session. A turn that opened a fresh native session is later
   * resumed by that native id, which derives a different key; the alias makes the second turn reuse
   * the process it already owns instead of spawning another one.
   */
  alias(fromKey: string, toKey: string): boolean {
    const entry = this.#entries.get(fromKey)
    if (!entry || this.#opening.has(toKey) || this.#entries.has(toKey)) return false
    this.#entries.set(toKey, entry)
    return true
  }

  /**
   * Marks the turn finished. `reusable: false` releases the process immediately. `resumable` says
   * whether this turn's native session can be continued after a release: a run that never got a
   * native id cannot, so it is kept for the long window instead of losing the conversation.
   */
  async settle(
    key: string,
    options: { reusable: boolean; keepForBackground?: boolean; resumable?: boolean }
  ): Promise<void> {
    const entry = this.#entries.get(key)
    if (!entry) return
    entry.busy = false
    if (options.resumable !== undefined) entry.resumable = options.resumable
    this.#wakeWaiters(entry)
    entry.lastActivityAt = this.#now()
    if (options.keepForBackground) {
      entry.backgroundTasks = Math.max(1, entry.backgroundTasks)
    }
    if (!options.reusable) {
      await this.release(key, 'error', entry.generation)
      return
    }
    this.#scheduleIdle(entry)
  }

  noteBackgroundTasks(key: string, count: number, hold: ProviderBackgroundHold = {}): void {
    const entry = this.#entries.get(key)
    if (!entry) return
    entry.backgroundTasks = Math.max(0, count)
    entry.backgroundHolds = count > 0 ? { ...entry.backgroundHolds, ...hold } : {}
    entry.lastActivityAt = this.#now()
    if (count > 0) this.#clearIdle(entry)
    // Provider activity restarts the four-hour budget, so the timer is re-armed either way.
    if (!entry.busy) this.#scheduleIdle(entry)
  }

  /** Records the Provider's own session id once the turn established it. */
  noteNativeSessionId(key: string, nativeSessionId: string): void {
    const entry = this.#entries.get(key)
    if (!entry) return
    entry.lastActivityAt = this.#now()
    this.#onNativeSessionId?.({
      key,
      provider: this.#provider,
      nativeSessionId,
      at: this.#now(),
      generation: entry.generation
    })
  }

  /** R4: resolves when the entry stops being busy, or when it is released. */
  #waitForIdle(key: string | Entry<T>, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiters = this.#waiters.get(key) ?? new Set<() => void>()
      const ready = (): void => {
        signal?.removeEventListener('abort', cancel)
        resolve()
      }
      const cancel = (): void => {
        waiters.delete(ready)
        if (waiters.size === 0) this.#waiters.delete(key)
        reject(signal?.reason)
      }
      waiters.add(ready)
      this.#waiters.set(key, waiters)
      signal?.addEventListener('abort', cancel, { once: true })
    })
  }

  #wakeWaiters(key: string | Entry<T>): void {
    const list = this.#waiters.get(key)
    if (!list) return
    this.#waiters.delete(key)
    for (const resolve of list) resolve()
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
    this.#onReleased?.({ key, provider: this.#provider, reason, at: this.#now(), generation: entry.generation })
    this.#wakeWaiters(entry)
    try {
      await entry.close()
    } catch {
      // A failed close must not resurrect a released session.
    }
  }

  async closeAll(reason: ProviderSessionReleaseReason = 'shutdown'): Promise<void> {
    const entries = [...new Set(this.#entries.values())]
    await Promise.all(entries.map((entry) => this.release(entry.key, reason, entry.generation)))
  }

  #clearIdle(entry: Entry<T>): void {
    if (!entry.idleTimer) return
    clearTimeout(entry.idleTimer)
    entry.idleTimer = undefined
  }

  #idleWindowMs(entry: Entry<T>): number {
    return entry.resumable ? this.#resumableIdleMs : this.#noResumeIdleMs
  }

  #scheduleIdle(entry: Entry<T>): void {
    this.#clearIdle(entry)
    const pinned = entry.backgroundTasks > 0 &&
      (entry.backgroundHolds.endsWithProcess === true || entry.backgroundHolds.agentListener === true)
    // G4: an idle thread is unbound from a process that is only being kept for background work, so
    // the shared session no longer reports it as attached.
    if (!entry.busy && entry.backgroundTasks > 0) this.#detachIdleAliases(entry)
    const releaseReason: ProviderSessionReleaseReason = pinned || entry.backgroundTasks === 0
      ? 'idle'
      : 'background_expired'
    const delay = pinned
      ? this.#idleWindowMs(entry)
      : entry.backgroundTasks > 0
        ? Math.max(1, entry.lastActivityAt + this.#maxBackgroundHoldMs - this.#now())
        : this.#idleWindowMs(entry)
    const timer = setTimeout(() => {
      if (this.#entries.get(entry.key) !== entry) return
      // Pinned work ends with the process, so the decision is re-made instead of expiring it.
      if (pinned && entry.backgroundTasks > 0 && !entry.busy) {
        this.#scheduleIdle(entry)
        return
      }
      if (entry.busy) return
      void this.release(entry.key, releaseReason, entry.generation)
    }, delay)
    timer.unref?.()
    entry.idleTimer = timer
  }

  #detachIdleAliases(entry: Entry<T>): void {
    for (const [candidate, other] of [...this.#entries]) {
      if (other === entry && candidate !== entry.key) this.#entries.delete(candidate)
    }
  }
}