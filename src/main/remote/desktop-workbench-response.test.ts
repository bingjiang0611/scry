import { describe, expect, it } from 'vitest'
import type { DesktopWorkbenchRequest } from '../../shared/desktop-workbench'
import { validateDesktopWorkbenchResponse } from './desktop-workbench-response'

describe('workspace activity in source control history', () => {
  const repositoryId = '1'.repeat(64)
  const query: DesktopWorkbenchRequest = { surface: 'sourceControl', cwd: '/repo', method: 'operations', args: [{ repositoryId }] }
  const record = { id: 'operation', repositoryId, startedAt: 1000, status: 'succeeded', message: 'ok' }

  it('accepts preparation and snapshot receipts alongside regular Git operations', () => {
    const history = ['commit', 'prepareWorkspace', 'worktreeSnapshot'].map(action => ({ ...record, action }))
    expect(() => validateDesktopWorkbenchResponse(query, history)).not.toThrow()
  })

  it('rejects unknown or coerced action and status values', () => {
    for (const value of [{ action: 'other' }, { action: ['prepareWorkspace'] }, { action: 'worktreeSnapshot', status: ['succeeded'] }]) {
      expect(() => validateDesktopWorkbenchResponse(query, [{ ...record, ...value }])).toThrow('invalid_desktop_workbench_response')
    }
  })
})
