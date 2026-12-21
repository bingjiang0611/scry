import type {
  AgentSteerRequest,
  AgentSteerResult
} from '@shared/runtime'
import type {
  DetectedAgent,
  ParsedTurn,
  ProjectMeta,
  ScryApi,
  SessionHistoryPage,
  SessionHistoryPageRequest,
  SessionMeta,
  SessionRef,
  TraceBacklogState,
  TraceBatchReceipt
} from '../preload'

export type {
  DetectedAgent,
  ParsedTurn,
  ProjectMeta,
  SessionHistoryPage,
  SessionHistoryPageRequest,
  SessionMeta,
  SessionRef,
  TraceBacklogState,
  TraceBatchReceipt
}
export type { McpMeta, SkillMeta } from '@shared/provider'

type OptionalBridgeMethod =
  | 'rendererReady'
  | 'setTheme'
  | 'performanceDiagnosticsEnabled'
  | 'rendererRestart'
  | 'reportRendererPerformance'
  | 'detectFast'
  | 'catalogHealth'
  | 'runControls'
  | 'onFocusedRun'
  | 'onQuestionAttention'
  | 'qoderAuthAccess'
  | 'openFilesAndFoldersSettings'
  | 'onRemoteSessionRecorded'
  | 'onDataUpdated'
  | 'onStopState'
  | 'loadSessionOlder'
  | 'turnTerminalEvidence'
  | 'onTraceHealth'
  | 'traceAck'
  | 'traceResynchronized'
  | 'focusedRunSnapshot'
  | 'unreadSessions'
  | 'viewSessions'
  | 'watchSessionDetail'
  | 'onUnreadSessions'
  // D5: added after the first D5 release, so a stale dev preload stays explicit in the UI.
  | 'runCheckpoint'
  // D1: added with the host-authoritative queue writes.
  | 'reorderQueuedRun'
  | 'handoffCursor'
  | 'editQueuedRun'
  | 'steerQueuedRun'
type RendererScryApi = Omit<ScryApi, OptionalBridgeMethod> & Partial<Pick<ScryApi, OptionalBridgeMethod>> & {
  /** Added by the native Steer bridge; optional keeps stale dev preload failures explicit in the UI. */
  steer?: (request: AgentSteerRequest) => Promise<AgentSteerResult>
}

declare global {
  interface Window {
    scry: RendererScryApi
  }
}

export {}
