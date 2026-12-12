import {
  memoryHistoryReaderSource,
  type HistoryReaderItem
} from '../../main/conversation-history-reader'
import type { HistorySnapshotStore } from './groups/history'

/**
 * The frozen history a run may be asked about, as data. The endpoint cannot rebuild the reader's
 * closures, so the items travel instead and are turned back into a source here.
 */
export interface ScopedHistory {
  runId: string
  snapshotId: string
  items: HistoryReaderItem[]
}

export interface HistorySnapshotRouter {
  /** @returns whether this run's history became answerable. */
  keep(providerSessionKey: string, history: ScopedHistory | undefined): boolean
  /** Drops every run of one Provider session; a released session keeps no snapshot. */
  /**
   * Moves a Provider session's history onto the name it adopted. A released session drops the
   * same entries it would have dropped under the provisional name.
   */
  adopt(from: string, to: string): void
  release(providerSessionKey: string): void
}

/**
 * One snapshot per run, at most one live run per Provider session: the newest run replaces the
 * previous one, so a second turn answers from its own snapshot instead of the first turn's.
 */
export function createHistorySnapshotRouter(
  snapshots: HistorySnapshotStore,
  log?: (line: string) => void
): HistorySnapshotRouter {
  const bySession = new Map<string, Set<string>>()
  return {
    keep(providerSessionKey, history) {
      if (!history || history.items.length === 0) return false
      try {
        snapshots.keep(history.runId, {
          snapshotId: history.snapshotId,
          source: memoryHistoryReaderSource(history.items)
        })
      } catch (error) {
        // Identifiers only: entry text never reaches the log.
        log?.(`daemon.mcp-history unavailable run=${history.runId} ${error instanceof Error ? error.name : 'invalid'}`)
        return false
      }
      const owned = bySession.get(providerSessionKey) ?? new Set<string>()
      for (const previous of owned) {
        if (previous !== history.runId) snapshots.drop(previous)
      }
      owned.clear()
      owned.add(history.runId)
      bySession.set(providerSessionKey, owned)
      return true
    },
    adopt(from, to) {
      if (from === to) return
      const owned = bySession.get(from)
      if (!owned) return
      bySession.delete(from)
      bySession.set(to, owned)
    },
    release(providerSessionKey) {
      for (const runId of bySession.get(providerSessionKey) ?? []) snapshots.drop(runId)
      bySession.delete(providerSessionKey)
    }
  }
}
