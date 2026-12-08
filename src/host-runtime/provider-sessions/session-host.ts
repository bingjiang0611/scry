import {
  ProviderSessionRegistry,
  type OpenedSession,
  type ProviderBackgroundHold,
  type ProviderBackgroundLostRecord,
  type ProviderSessionLifecycle,
  type ProviderSessionReleaseReason,
  type RegistrySession
} from './session-registry'

export type {
  ProviderBackgroundHold,
  ProviderBackgroundLostRecord,
  ProviderSessionReleaseReason
}
export {
  SESSION_BACKGROUND_HOLD_MS,
  SESSION_IDLE_NO_RESUME_MS,
  SESSION_IDLE_RESUMABLE_MS
} from './session-registry'

export interface ProviderSessionHostOptions extends ProviderSessionLifecycle {
  /** A Provider that builds its observations in one place passes the lifecycle object already built. */
  lifecycle?: ProviderSessionLifecycle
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
}

/**
 * C1/G1/G4: the async view of the one session registry. A turn asks the host for a session: the host
 * waits instead of closing a live one, opens when the key has no session, and leaves the lifetime to
 * the registry so every Provider reuses, releases and records the same way.
 */
export class ProviderSessionHost<T> {
  readonly #registry: ProviderSessionRegistry<T>
  // Opening keys reserve their slot before open() yields; aliases share the entry's waiters.
  readonly #opening = new Set<string>()
  readonly #waiters = new Map<string | RegistrySession<T>, Set<() => void>>()

  constructor(options: ProviderSessionHostOptions = {}) {
    this.#registry = new ProviderSessionRegistry<T>({
      provider: options.provider ?? 'unknown',
      ...(options.resumable === undefined ? {} : { resumable: options.resumable }),
      ...(options.resumableIdleMs === undefined ? {} : { resumableIdleMs: options.resumableIdleMs }),
      ...(options.noResumeIdleMs === undefined ? {} : { noResumeIdleMs: options.noResumeIdleMs }),
      ...(options.maxBackgroundHoldMs === undefined ? {} : { maxBackgroundHoldMs: options.maxBackgroundHoldMs }),
      ...(options.now === undefined ? {} : { now: options.now }),
      lifecycle: {
        ...options.lifecycle,
        ...(options.onOpened === undefined ? {} : { onOpened: options.onOpened }),
        ...(options.onNativeSessionId === undefined ? {} : { onNativeSessionId: options.onNativeSessionId }),
        ...(options.onReleased === undefined ? {} : { onReleased: options.onReleased }),
        // G5: the option is declared on the host itself, so it must survive this rebuild; dropping it
        // left Antigravity's background-loss hook wired to nothing.
        ...(options.onBackgroundLost === undefined ? {} : { onBackgroundLost: options.onBackgroundLost })
      }
    })
  }

  /** The registry behind the host, for a Provider whose pool needs the same lifetime decisions. */
  get registry(): ProviderSessionRegistry<T> {
    return this.#registry
  }

  get size(): number {
    return this.#registry.size
  }

  /**
   * Reuses a live session for `key`, or opens one. A busy session is waited for, never closed:
   * closing it would kill a turn another conversation is still running (R4).
   */
  async acquire(
    key: string,
    open: () => Promise<OpenedSession<T>>,
    isClosed?: (entry: { value: T; sessionId: string }) => boolean,
    signal?: AbortSignal
  ): Promise<{ value: T; sessionId: string; reused: boolean; generation: number }> {
    for (;;) {
      signal?.throwIfAborted()
      const existing = this.#registry.get(key)
      if (existing) {
        if (isClosed?.(existing)) {
          await this.#registry.release(key, 'error', existing.generation)
        } else if (existing.busy) {
          await this.#waitForIdle(existing, signal)
        } else {
          this.#registry.begin(existing)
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
        const entry = this.#registry.adopt(key, opened)
        return { value: entry.value, sessionId: entry.sessionId, reused: false, generation: entry.generation }
      } finally {
        this.#opening.delete(key)
        this.#wakeWaiters(key)
      }
    }
  }

  alias(fromKey: string, toKey: string): boolean {
    if (this.#opening.has(toKey)) return false
    return this.#registry.alias(fromKey, toKey)
  }

  /** Marks the turn finished. `reusable: false` releases the process immediately. */
  settle(
    key: string,
    options: { reusable: boolean; keepForBackground?: boolean; resumable?: boolean; idleMs?: number }
  ): Promise<void> {
    const entry = this.#registry.get(key)
    if (!entry) return Promise.resolve()
    this.#wakeWaiters(entry)
    return this.#registry.settle(entry, options)
  }

  noteBackgroundTasks(key: string, taskIds: readonly string[], hold: ProviderBackgroundHold = {}): void {
    const entry = this.#registry.get(key)
    if (entry) this.#registry.noteBackgroundTasks(entry, taskIds, hold)
  }

  /** Records the Provider's own session id once the turn established it. */
  noteNativeSessionId(key: string, nativeSessionId: string): void {
    const entry = this.#registry.get(key)
    if (entry) this.#registry.noteNativeSessionId(entry, nativeSessionId)
  }

  /** R4: resolves when the entry stops being busy, or when it is released. */
  #waitForIdle(key: string | RegistrySession<T>, signal?: AbortSignal): Promise<void> {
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

  #wakeWaiters(key: string | RegistrySession<T>): void {
    const list = this.#waiters.get(key)
    if (!list) return
    this.#waiters.delete(key)
    for (const resolve of list) resolve()
  }

  release(key: string, reason: ProviderSessionReleaseReason, generation?: number): Promise<void> {
    const entry = this.#registry.get(key)
    if (entry) this.#wakeWaiters(entry)
    return this.#registry.release(key, reason, generation)
  }

  closeAll(reason: ProviderSessionReleaseReason = 'shutdown'): Promise<void> {
    return this.#registry.closeAll(reason)
  }
}