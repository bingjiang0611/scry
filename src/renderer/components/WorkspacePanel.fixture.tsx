import type { WorkspaceEntry } from '@shared/workspace'
import { defineFixture } from '../fixture-kit'
import type { WorkspaceApi } from '../workbench-api'
import { WorkspacePanel } from './WorkspacePanel'

const now = Date.UTC(2026, 11, 22, 0, 0, 0)
const rootEntries: WorkspaceEntry[] = [
  { name: 'src', path: 'src', kind: 'directory', mtimeMs: now },
  { name: 'README.md', path: 'README.md', kind: 'file', size: 1240, mtimeMs: now },
  { name: 'package.json', path: 'package.json', kind: 'file', size: 1842, mtimeMs: now },
  { name: 'index.ts', path: 'index.ts', kind: 'file', size: 320, mtimeMs: now }
]

const api = {
  workspaceList: async ({ path }: { path?: string }) => ({
    entries: path ? [] : rootEntries,
    truncated: false
  })
} as unknown as WorkspaceApi

export const files = defineFixture({
  width: 420,
  height: 560,
  render: () => (
    <div className="surface-content" style={{ height: '100%' }}>
      <WorkspacePanel cwd="/work/app" onClose={() => {}} onAddReference={() => {}} api={api} />
    </div>
  )
})
