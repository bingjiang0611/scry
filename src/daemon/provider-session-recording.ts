import type { EventSink } from '../host-runtime/orchestration/event-sink'
import {
  recordProviderSessionNativeId,
  recordProviderSessionOpened,
  recordProviderSessionReleased
} from '../host-runtime/orchestration/provider-session-records'
import { ProviderSessionHost } from '../host-runtime/provider-sessions/session-host'
import type { ProviderBackgroundLostRecord } from '../host-runtime/provider-sessions/session-registry'
import { storeProviderBackgroundLossNote } from './provider-background-loss-note'
import { releaseProviderSessionInjection } from './mcp/injection-service'
import { providerResumesSession } from '../main/providers/session-capabilities'
import type { AntigravityProcessSession } from '../main/providers/antigravity-session'

/**
 * C1: the daemon owns Provider session lifetime, so opening, learning the native id, and releasing
 * a session become durable rows with a reason. The sink is resolved per call because the
 * orchestration authority is created after the Provider runtime.
 */
/**
 * C1: Pi keeps its own process pool, so it reports its lifecycle through this observer instead of
 * the Antigravity host. The rows land in the same table, so both providers' release reasons read
 * the same way.
 */
/**
 * C1: any Provider that keeps a process reports its pool lifecycle here, so "reused" and
 * "released because idle" are stored facts instead of log lines.
 */
export function createProcessSessionObserver(
  getSink: () => Pick<EventSink, 'handle' | 'isWriteIndeterminate'> | undefined
): {
  onOpened: (key: string, provider: string, at: number, generation?: number) => void
  onNativeSessionId: (key: string, nativeSessionId: string, generation?: number) => void
  onReleased: (key: string, reason: string, at: number, generation?: number, orchestrationKey?: string) => void
  onBackgroundLost: (record: ProviderBackgroundLostRecord) => void
} {
  const db = () => {
    const sink = getSink()
    if (!sink || !sink.handle.db.open || sink.isWriteIndeterminate()) return undefined
    return sink.handle.db
  }
  return {
    onOpened: (key, provider, at, generation) => {
      const live = db()
      if (live) recordProviderSessionOpened(live, { key, provider, at, ...(generation === undefined ? {} : { generation }) })
    },
    onNativeSessionId: (key, nativeSessionId, generation) => {
      const live = db()
      if (live) recordProviderSessionNativeId(live, key, nativeSessionId, generation)
    },
    onReleased: (key, reason, at, generation, orchestrationKey) => {
      const live = db()
      if (live) recordProviderSessionReleased(live, key, reason, at, generation)
      // The Provider session that carried the endpoint credential is gone: revoke it and drop any
      // 0600 file, so a released process leaves no usable secret behind.
      if (orchestrationKey) void releaseProviderSessionInjection(orchestrationKey).catch(() => 0)
    },
    onBackgroundLost: (record) => {
      const live = db()
      if (!live || !record.sessionId) return
      storeProviderBackgroundLossNote(live, {
        provider: record.provider,
        nativeSessionId: record.sessionId,
        taskIds: record.taskIds,
        reason: record.reason
      })
    }
  }
}

export function createDaemonProviderSessions(
  getSink: () => Pick<EventSink, 'handle' | 'isWriteIndeterminate'> | undefined
): ProviderSessionHost<AntigravityProcessSession> {
  const db = () => {
    const sink = getSink()
    if (!sink || !sink.handle.db.open || sink.isWriteIndeterminate()) return undefined
    return sink.handle.db
  }
  return new ProviderSessionHost<AntigravityProcessSession>({
    provider: 'antigravity',
    // G4: the idle window comes from the capability table, not from this file.
    resumable: providerResumesSession('antigravity'),
    onOpened: (record) => {
      const live = db()
      if (live) recordProviderSessionOpened(live, record)
    },
    onNativeSessionId: (record) => {
      const live = db()
      if (live) recordProviderSessionNativeId(live, record.key, record.nativeSessionId, record.generation)
    },
    onReleased: (record) => {
      const live = db()
      if (live) recordProviderSessionReleased(live, record.key, record.reason, record.at, record.generation)
      if (record.orchestrationKey) void releaseProviderSessionInjection(record.orchestrationKey).catch(() => 0)
    },
    onBackgroundLost: (record) => {
      const live = db()
      if (!live || !record.sessionId) return
      storeProviderBackgroundLossNote(live, {
        provider: record.provider,
        nativeSessionId: record.sessionId,
        taskIds: record.taskIds,
        reason: record.reason
      })
    }
  })
}

/** C1: every Provider session observer reads the same authority, so the host builds them together. */
export function createProviderSessionObservers(getSink: () => EventSink | undefined) {
  return {
    providerSessions: createDaemonProviderSessions(getSink),
    piSessions: createProcessSessionObserver(getSink),
    codexSessions: createProcessSessionObserver(getSink),
    openCodeSessions: createProcessSessionObserver(getSink),
    qoderSessions: createProcessSessionObserver(getSink)
  }
}
