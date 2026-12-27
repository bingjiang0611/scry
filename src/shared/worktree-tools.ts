import type { ScExpected, ScRef } from './source-control.js'
import type { WorkspaceDependencyResult } from './workspace-selection-input.js'
import type { PreparedWorkspace } from './workspace-selection.js'
import type { WorktreeSnapshot, WorktreeSnapshotEntry } from './worktree-snapshot.js'

export interface WorkspaceDependencySettings {
  enabled: boolean
  cachedAt: number | null
  bytes: number | null
  preferenceUnavailable?: true
  cacheUnavailable?: true
}

export interface WorktreeOverview {
  settings: WorkspaceDependencySettings
  dependencies?: WorkspaceDependencyResult
  snapshots: WorktreeSnapshotEntry[]
  snapshotsUnavailable?: true
}

export type DependencyChange = ScRef & (
  | { action: 'reuse'; enabled: boolean }
  | { action: 'clear' }
)

export type WorktreeSnapshotRequest = ScExpected & { operationId: string } & (
  | { action: 'save' }
  | { action: 'restore' | 'delete'; snapshotId: string }
  | { action: 'fork'; snapshotId: string; branch: string }
)

export type WorktreeSnapshotResult =
  | { action: 'save'; snapshot: WorktreeSnapshot }
  | { action: 'restore'; backup: WorktreeSnapshot }
  | { action: 'delete' }
  | { action: 'fork'; workspace: PreparedWorkspace }

export interface WorktreeToolsApi {
  read: (request: ScRef) => Promise<WorktreeOverview>
  configure: (request: DependencyChange) => Promise<WorkspaceDependencySettings>
  snapshot: (request: WorktreeSnapshotRequest) => Promise<WorktreeSnapshotResult>
}
