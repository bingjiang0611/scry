import { describe, expect, it, vi } from 'vitest'
import type { WorkspaceStartSelection, WorkspaceStartStatus } from '@shared/workspace-selection'
import { prepareWorkspaceWithReceipt } from './managed-first-send'
import { workspaceRecovery } from './workspace-drafts'

const selection: WorkspaceStartSelection = {
  operationId: 'f4826a0a-ef56-4309-8d70-e3cd76f0181c', intent: {
    repositoryId: 'a'.repeat(64), expectedRevision: 'b'.repeat(64),
    kind: 'newWorktree', newBranch: 'topic', base: { kind: 'local', name: 'refs/heads/main', head: 'c'.repeat(40) }
  }
}
function response(): WorkspaceStartStatus {
  const operationId = selection.operationId
  return {
    phase: 'prepared', operation: { id: operationId, repositoryId: selection.intent.repositoryId, action: 'prepareWorkspace',
      status: 'succeeded', message: 'done', startedAt: 1 },
    workspace: { cwd: '/worktree', operationId, worktreeId: 'd'.repeat(24), repositoryId: 'e'.repeat(64), branchRef: null, head: 'c'.repeat(40) }
  }
}

describe('automatic continuation after a lost workspace reply', () => {
  it.each(['git_requested', 'start_requested'] as const)('only releases %s for reselection after acknowledgement', phase => {
    const data = response()
    data.phase = phase
    data.operation.status = 'unknown'
    expect(workspaceRecovery(data)).toMatchObject({ locked: true, reason: expect.any(String) })
    data.operation.acknowledged = true
    expect(workspaceRecovery(data)).toMatchObject({ locked: false, reason: expect.stringContaining('重新选择') })
    data.phase = 'registered'
    expect(workspaceRecovery(data).locked).toBe(true)
  })
  it.each(['failed', 'unknown', 'different request', 'cancelled'] as const)('never dispatches a %s result', async reason => {
    const data = response()
    if (reason === 'different request') data.operation.id = 'e4826a0a-ef56-4309-8d70-e3cd76f0181c'
    else if (reason === 'cancelled') Object.assign(data, { cancelled: true })
    else data.operation.status = reason
    const createAndSend = vi.fn()
    const attempt = prepareWorkspaceWithReceipt('/project', selection, {
      prepare: async () => { throw new Error('lost reply') },
      inspectStart: async () => ({ status: 'available', data })
    }).then(createAndSend)
    await expect(attempt).rejects.toThrow()
    expect(createAndSend).not.toHaveBeenCalled()
  })
})
