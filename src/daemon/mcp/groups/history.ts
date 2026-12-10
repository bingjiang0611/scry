import {
  historyReaderPage,
  historyReaderTool,
  type HistoryReaderSource
} from '../../../main/conversation-history-reader'
import type { ToolGroup } from '../tool-group'
import type { ToolResult } from '../tool-group'

/**
 * The first tool group: the frozen-history reader moved out of its per-run endpoint
 * into the shared base server (design §1.2). Tool name and pager stay identical; the
 * server name is `scry_mcp` and `scry_history` remains an alias for two releases.
 */

export const HISTORY_GROUP_ID = 'history.read'

/** Read-only, bounded, and inside the 35 s server budget. */
export const HISTORY_GROUP_LIMITS = { perRun: 50, perMinute: 30, maxConcurrent: 4, timeoutMs: 10_000 } as const

export interface HistorySnapshot {
  snapshotId: string
  source: HistoryReaderSource
}

export interface HistorySnapshotStore {
  /** Called when the run freezes its omitted history. */
  keep(runId: string, snapshot: HistorySnapshot): void
  get(runId: string): HistorySnapshot | undefined
  /** Called when the run settles, so a finished run never keeps serving its snapshot. */
  drop(runId: string): boolean
}

export function createHistorySnapshotStore(): HistorySnapshotStore {
  const byRun = new Map<string, HistorySnapshot>()
  return {
    keep(runId, snapshot) {
      byRun.set(runId, snapshot)
    },
    get: (runId) => byRun.get(runId),
    drop: (runId) => byRun.delete(runId)
  }
}

function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) }
}

export function createHistoryGroup(snapshots: HistorySnapshotStore): ToolGroup {
  return {
    id: HISTORY_GROUP_ID,
    schemaVersion: 1,
    access: 'read',
    tools: [{
      name: historyReaderTool.name,
      description: historyReaderTool.description,
      inputSchema: historyReaderTool.inputSchema,
      annotations: historyReaderTool.annotations
    }],
    limits: HISTORY_GROUP_LIMITS,
    providers: {},
    async handle({ caller, args }) {
      const snapshot = snapshots.get(caller.runId)
      if (!snapshot) {
        // History is an input, so a missing snapshot fails closed instead of answering empty.
        return textResult('Frozen history is not available for this run', true)
      }
      try {
        return textResult(JSON.stringify(await historyReaderPage(snapshot.source, snapshot.snapshotId, args)))
      } catch (error) {
        return textResult(error instanceof Error ? error.message : 'History reader request failed', true)
      }
    }
  }
}
