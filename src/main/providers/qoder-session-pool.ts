import type { Daemon, Query } from '@qoder-ai/qoder-agent-sdk'
import { createQoderSession, type QoderSession, type QoderTurnChannel } from './qoder-session'
import { ProviderSessionHost } from '../../host-runtime/provider-sessions/session-host'
import type { ProviderId } from '../../shared/provider'
import { idleWindowFor, type SessionLifecycleObserver } from './session-pool-policy'
import { providerResumesSession } from './session-capabilities'

/**
 * R3: the session's SDK callbacks (the permission hook) belong to whichever turn is running now,
 * not to the turn that opened the session.
 */
export interface QoderSessionTurnSlot {
  /** Reassigned by each turn before it begins; the opener's closures read it. */
  current: unknown
  /** Owned by the session: this conversation's daemon, stopped when the session is released. */
  daemon?: Daemon
}

/** A kept Qoder session, plus the per-turn state the SDK callbacks read. */
export interface QoderSessionLease {
  readonly key: string
  readonly query: Query
  /** The mutable per-turn slot shared by every turn of this session. */
  readonly turn: QoderSessionTurnSlot
  beginTurn(): QoderTurnChannel
  /** Hands the next user message to the SDK and resolves when its prompt reader pulls it. */
  send(message: unknown): Promise<boolean>
  /** The native session this CLI reported, so the observer can bind it to the key. */
  recordNativeSession(nativeSessionId: string): void
  /** C3: messages that arrive after the turn ended — a settled turn's child still reports here. */
  watchIdle(listener: (message: Record<string, unknown>) => void): () => void
  /**
   * The turn ended; the session may now wait for its idle window. `dead` says the process went away
   * during the turn, so it cannot serve another one (R12).
   */
  release(options?: { dead?: boolean }): void | Promise<void>
  /** G5: the child tasks this session still owes; a release while it owes them loses them. */
  noteBackgroundTasks(taskIds: readonly string[]): void
  /** The CLI reported the process gone: the next acquire must open a new one (R12). */
  markExited(): void
  close(): Promise<void>
}

export interface QoderOpenedSession {
  query: Query
  /** Owned by the session, not the turn: a per-session MCP config file outlives one turn. */
  dispose?: () => void | Promise<void>
  /** Live getter for the orchestration credential key bound to this session. */
  orchestrationReleaseKey?: () => string
}

/**
 * Creates the SDK query for a new session; the pool supplies the prompt stream and owns its reader.
 * The turn slot lets those closures reach the turn that is running now (R3).
 */
export type QoderSessionOpener = (
  prompt: AsyncIterable<unknown>,
  signal: AbortSignal,
  turn: QoderSessionTurnSlot
) => QoderOpenedSession | Promise<QoderOpenedSession>

export interface QoderSessionPoolOptions {
  /**
   * Always a `ProviderId`: the daemon writes session records and resolves a lost background task's
   * owner by this name, and both are keyed by the Provider the rest of the host uses.
   */
  provider?: ProviderId
  observer?: SessionLifecycleObserver
  idleMs?: number
  now?: () => number
}

export interface QoderSessionPool {
  /**
   * R4/R12: a busy key is waited for, never overwritten and never given a second process. The next
   * turn continues the same session once the running one ends.
   */
  acquire(key: string, open: QoderSessionOpener): Promise<QoderSessionLease>
  /** Every live key, for a caller that must report what the pool holds. */
  keys(): string[]
  disposeAll(reason?: 'dispose'): Promise<void>
}

interface SessionValue {
  lease: QoderSessionLease
  session: QoderSession
  prompt: ReturnType<typeof createPromptStream>
  controller: AbortController
  dispose: (() => void) | undefined
  /** The process is gone; the entry is only kept until the waiter's acquire replaces it. */
  exited: boolean
}

/** G4: Qoder resumes by native id, so the shared table gives it the two-minute window. */
export function qoderIdleWindowMs(env: Readonly<Record<string, string | undefined>>): number {
  return idleWindowFor('qoder', env, 'SCRY_QODER_IDLE_MS')
}

/**
 * C1: a Qoder session is reused only for the exact key it was opened with — the caller folds the
 * continuation identity, permission mode and MCP fingerprint into that key, so a mismatch opens a new
 * session instead of reusing one whose options no longer describe this turn.
 *
 * Lifetime follows the shared registry: the idle window of a Provider that can resume, no cap and no
 * eviction. `native:<id>|...` keys are aliases of the session that reported that native id, so a
 * later turn finds the process it already owns.
 */
export function createQoderSessionPool(options: QoderSessionPoolOptions): QoderSessionPool {
  const idleMs = options.idleMs ?? qoderIdleWindowMs(process.env)
  const host = new ProviderSessionHost<SessionValue>({
    provider: options.provider ?? 'qoder',
    resumable: providerResumesSession('qoder'),
    resumableIdleMs: idleMs,
    noResumeIdleMs: idleMs,
    ...(options.now === undefined ? {} : { now: options.now }),
    lifecycle: {
      onOpened: (record) => options.observer?.onOpened?.(record.key, record.provider, record.at, record.generation),
      onNativeSessionId: (record) => options.observer?.onNativeSessionId?.(record.key, record.nativeSessionId, record.generation),
      onReleased: (record) => options.observer?.onReleased?.(record.key, record.reason, record.at, record.generation, record.orchestrationKey),
      onBackgroundLost: (record) => options.observer?.onBackgroundLost?.(record)
    }
  })
  /** R3: native session id -> the key whose process reported it, so a resume finds that process. */
  const nativeKeys = new Map<string, string>()

  const resolveKey = (key: string): string => {
    const match = /^native:([^|]+)\|(.*)$/.exec(key)
    if (!match) return key
    const owner = nativeKeys.get(match[1]!)
    // Reuse only when the turn asks for the same options the session was opened with.
    return owner !== undefined && owner.endsWith(`|${match[2]}`) ? owner : key
  }

  return {
    async acquire(key, open) {
      const target = resolveKey(key)
      const lease = await host.acquire(target, async () => {
        const controller = new AbortController()
        const prompt = createPromptStream()
        const turn: QoderSessionTurnSlot = { current: undefined }
        const opened = await open(prompt.stream, controller.signal, turn)
        const session = createQoderSession(opened.query)
        const value: SessionValue = {
          session,
          controller,
          prompt,
          dispose: opened.dispose,
          exited: false,
          lease: undefined as unknown as QoderSessionLease
        }
        value.lease = {
          key: target,
          query: opened.query,
          turn,
          beginTurn: () => session.beginTurn(),
          send: (message) => prompt.push(message),
          recordNativeSession: (nativeSessionId) => {
            // R3: the alias is how the next turn of this conversation finds this process again.
            nativeKeys.set(nativeSessionId, target)
            host.noteNativeSessionId(target, nativeSessionId)
          },
          watchIdle: (listener) => session.watchIdle(listener),
          release: (releaseOptions) => {
            // R12: a session whose process died during the turn cannot serve the next one.
            if (releaseOptions?.dead || value.exited || session.closed) {
              return host.settle(target, { reusable: false })
            }
            return host.settle(target, { reusable: true })
          },
          noteBackgroundTasks: (taskIds) => {
            // G5: the work ends with this process, so the note is what the conversation gets when it goes.
            host.noteBackgroundTasks(target, taskIds, { endsWithProcess: true })
          },
          markExited: () => { value.exited = true },
          close: () => host.release(target, 'error')
        }
        return {
          value,
          sessionId: target,
          ...(opened.orchestrationReleaseKey ? { orchestrationReleaseKey: opened.orchestrationReleaseKey } : {}),
          close: async () => {
            controller.abort()
            prompt.close()
            for (const [nativeId, owner] of nativeKeys) {
              if (owner === target) nativeKeys.delete(nativeId)
            }
            try { await value.dispose?.() } catch { /* the session is gone either way */ }
            await session.close()
          }
        }
      })
      const entry = lease.value
      // A process that exited before this turn took it cannot serve it.
      if (entry.exited || entry.session.closed) {
        await host.release(target, 'error', lease.generation)
        return this.acquire(key, open)
      }
      return entry.lease
    },
    keys: () => host.registry.entries().map((entry) => entry.key),
    async disposeAll() {
      await host.closeAll('shutdown')
    }
  }
}

/**
 * The SDK keeps a session alive only while the prompt is an async iterable, so the prompt outlives a
 * turn. `beginTurn` is the caller's promise that the next pushed message belongs to a fresh turn.
 */
function createPromptStream(): {
  stream: AsyncIterable<unknown>
  push: (message: unknown) => Promise<boolean>
  close: () => void
} {
  let wake: (() => void) | undefined
  const queued: Array<{ message: unknown; consumed: () => void }> = []
  let open = true
  const stream = (async function* (): AsyncIterable<unknown> {
    for (;;) {
      if (queued.length > 0) {
        const next = queued.shift()!
        next.consumed()
        yield next.message
        continue
      }
      if (!open) return
      await new Promise<void>((resolve) => { wake = resolve })
    }
  })() as AsyncIterable<unknown>
  return {
    stream,
    push: (message) => new Promise<boolean>((consumed) => {
      queued.push({ message, consumed: () => consumed(true) })
      const w = wake
      wake = undefined
      w?.()
    }),
    // Ends the stream the SDK reads, so closing a session does not leave a parked generator behind.
    close: () => { open = false; const w = wake; wake = undefined; w?.() }
  }
}
