export interface RemoteBackgroundTask {
  name: string
  kind: 'subagent' | 'command' | 'workflow' | 'step'
}

export interface RemoteBackgroundSummary {
  source: 'pi' | 'rotom'
  state: 'working' | 'waiting' | 'inactive'
  count: number
  tasks: RemoteBackgroundTask[]
  truncated: boolean
}

export interface RemoteHistoryTurn {
  runId?: string
  userText: string
  items: { kind: 'output' | 'reasoning' | 'tool' | 'tool_result'; text: string }[]
  discardedAt?: number
}

export interface RemoteHistoryTurnsPage {
  turns: RemoteHistoryTurn[]
  offset: number
  totalTurns: number
  hasOlder: boolean
  snapshot: string
  source: 'active_memory' | 'indexed_archive' | 'index_rebuild' | 'monolithic' | 'claude_transcript' | 'pi_native' | 'rotom_native' | 'managed_conversation'
  completeness: 'partial' | 'complete'
  pageComplete?: true
  sourceWarning?: 'native_unavailable'
  background?: RemoteBackgroundSummary
}
