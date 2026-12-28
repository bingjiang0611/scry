import { workspaceOperationIdPattern } from './workspace-selection-input.js'

export interface WorktreeSnapshot {
  id: string
  createdAt: number
  head: string
  branch: string | null
  files: number
  automatic: boolean
}

export type WorktreeSnapshotEntry = WorktreeSnapshot | { id: string; unreadable: true }

export function isWorktreeSnapshot(value: unknown): value is WorktreeSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Partial<WorktreeSnapshot>
  return typeof row.id === 'string' && workspaceOperationIdPattern.test(row.id) &&
    typeof row.automatic === 'boolean' && Number.isSafeInteger(row.createdAt) &&
    typeof row.head === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(row.head) &&
    (row.branch === null || (typeof row.branch === 'string' && row.branch.length <= 4096)) &&
    typeof row.files === 'number' && Number.isInteger(row.files) && row.files >= 0 && row.files <= 256
}
