import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { WorkspaceSelectionController } from '../hooks/useWorkspaceSelection'
import { workspaceCopy } from '../constants/workspace-copy'
import { WorkspaceContext, workspaceSelectionAttentionItems } from './WorkspacePicker'

function makeController(blockedReason?: string, options: {
  noSelection?: boolean
  operation?: WorkspaceSelectionController['operation']
  busy?: boolean
} = {}): WorkspaceSelectionController {
  return {
    selection: options.noSelection ? undefined : { operationId: 'draft-operation', intent: { kind: 'newWorktree', repositoryId: 'repo', expectedRevision: 'revision',
      base: { kind: 'local', name: 'refs/heads/main', head: 'head' }, newBranch: 'scry/12345678' } },
    sendLabel: workspaceCopy.createSend,
    editor: { key: 'draft', menu: 'workspace', query: '' },
    open: false, close: vi.fn(), show: vi.fn(), changeEditor: vi.fn(),
    choices: undefined, metadata: undefined, loading: false, validating: false, error: undefined,
    refresh: vi.fn(), nextPage: vi.fn(), firstPage: vi.fn(), reset: vi.fn(),
    chooseNewWorktree: vi.fn(async () => {}), chooseBranch: vi.fn(async () => {}), chooseWorktree: vi.fn(async () => {}),
    inspect: vi.fn(async () => {}), operation: options.operation,
    blockedReason, canChange: !blockedReason, busy: options.busy ?? false, editable: true, workspaceSetup: null
  }
}

function renderContext(blockedReason?: string, options: {
  cwd?: string | null
  noSelection?: boolean
  operation?: WorkspaceSelectionController['operation']
  busy?: boolean
} = {}) {
  const controller = makeController(blockedReason, options)
  return renderToStaticMarkup(<WorkspaceContext controller={controller}
    cwd={options.cwd === undefined ? '/workspace' : options.cwd} onOpenRun={vi.fn()} />)
}

describe('compact workspace context', () => {
  it('keeps workspace context to pure environment triggers without inline paragraphs or recovery rows', () => {
    const html = renderContext()
    expect(html.match(/<button/g)).toHaveLength(2)
    expect(html).not.toContain('workspace-context-recovery')
    expect(html).not.toContain('workspace-apply')
    expect(html).not.toMatch(/<p(?:\s|>)/)

    const blockedHtml = renderContext('inspection unavailable')
    expect(blockedHtml.match(/<button/g)).toHaveLength(2)
    expect(blockedHtml).not.toContain('workspace-context-recovery')
    expect(blockedHtml).not.toMatch(/<p(?:\s|>)/)
  })

  it('renders no disabled workspace or branch trigger when there is no working directory and nothing to recover', () => {
    const html = renderContext(undefined, { cwd: null, noSelection: true })
    expect(html).toBe('')
  })

  it('projects inspection failures, prepared, unknown start, and registered phases into ComposerAttention items', () => {
    const failed = workspaceSelectionAttentionItems(makeController('inspection unavailable'))
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ tone: 'warn', title: 'inspection unavailable' })
    expect(failed[0].action?.label).toBe(workspaceCopy.inspect)

    const loading = workspaceSelectionAttentionItems(makeController(workspaceCopy.loading))
    expect(loading).toHaveLength(0)

    const op = { id: 'op-1', kind: 'workspace.prepare', status: 'succeeded' } as unknown as NonNullable<WorkspaceSelectionController['operation']>['operation']
    const prepared = workspaceSelectionAttentionItems(makeController(undefined, {
      operation: { operation: op, phase: 'prepared' }
    }))
    expect(prepared).toHaveLength(1)
    expect(prepared[0]).toMatchObject({ tone: 'info', highRisk: false, title: workspaceCopy.prepared })

    const unknown = workspaceSelectionAttentionItems(makeController(workspaceCopy.unknown, {
      operation: { operation: op, phase: 'start_requested' }
    }))
    expect(unknown).toHaveLength(1)
    expect(unknown[0]).toMatchObject({ tone: 'warn', priority: 1, highRisk: true, title: workspaceCopy.unknown })
    expect(unknown[0].action?.label).toBe(workspaceCopy.inspect)

    const openRun = vi.fn()
    const workspace = { operationId: 'op-3', repositoryId: 'repo', cwd: '/wt', worktreeId: 'wt-1', branchRef: 'refs/heads/scry/1', head: 'abc' }
    const registeredLocal = workspaceSelectionAttentionItems(makeController(workspaceCopy.registered, {
      operation: { operation: op, phase: 'registered', runId: 'run-1', workspace }
    }), openRun)
    expect(registeredLocal[0].action?.label).toBe(workspaceCopy.openRun)
    expect(registeredLocal[0].secondaryActions?.[0]?.label).toBe(workspaceCopy.inspect)

    // Remote surfaces without a real onOpenRun handler do not expose a dead open button.
    const registeredRemote = workspaceSelectionAttentionItems(makeController(workspaceCopy.registered, {
      operation: { operation: op, phase: 'registered', runId: 'run-1', workspace }
    }))
    expect(registeredRemote[0].action?.label).toBe(workspaceCopy.inspect)
    expect(registeredRemote[0].secondaryActions).toBeUndefined()
  })
})
