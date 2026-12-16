import { describe, expect, it } from 'vitest'
import { DesktopLanes, laneForRequest, type DesktopLaneEndpoint } from './desktop-lane'
import { fakeLaneConnector } from './desktop-lane-fixtures'

const endpoint: DesktopLaneEndpoint = { path: 'local.sock', caPEM: 'ca', certPEM: 'cert', keyPEM: 'key' }

function labelOf(request: unknown): 'workspace' | 'quota' | 'bulk' {
  const { op, method } = request as { op?: unknown; method?: unknown }
  if (op === 'workspaceSelection' && method === 'read') return 'workspace'
  if (op === 'usage') return 'quota'
  if (op === 'workspaceSelection' && method === 'setCwd') return 'bulk'
  throw new Error(`unexpected request ${JSON.stringify(request)}`)
}

describe('local workspace read lane', () => {
  it('keeps the App local workspace read off the bulk and quota lanes', () => {
    const read = { op: 'workspaceSelection', method: 'read', args: [] }
    for (const method of ['prepare', 'inspectStart', 'cancelStart', 'validateBranch']) {
      expect(laneForRequest({ ...read, method })).toBe('bulk')
    }
    // Only the App's own daemon has this lane; a paired device keeps bulk.
    expect(laneForRequest(read, 'network')).toBe('bulk')
    expect(laneForRequest({ op: 'usage', method: 'quotas' })).toBe('status')
    expect(laneForRequest({ op: 'workspaceSelection', method: 'setCwd' })).toBe('bulk')
  })

  it('finishes switching reads and the quota check while a workspace read is held', async () => {
    const order: string[] = []
    let releaseWorkspace: () => void = () => { throw new Error('workspace read was never armed') }
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    const workspaceHeld = new Promise<void>(resolve => { releaseWorkspace = resolve })
    const lanes = new DesktopLanes(fakeLaneConnector(async ({ request }) => {
      const label = labelOf(request)
      // The host is busy rescanning the worktree: nothing on this lane answers yet.
      if (label === 'workspace') {
        markStarted()
        await workspaceHeld
      }
      order.push(label)
      return { ok: true }
    }))
    const call = (request: Record<string, unknown>) => lanes.request(laneForRequest(request), 'conn-1', { endpoint, request, replayable: true })
    const workspace = call({ op: 'workspaceSelection', method: 'read', args: [] })
    await started
    const bulk = call({ op: 'workspaceSelection', method: 'setCwd' })
    const quota = call({ op: 'usage', method: 'quotas' })
    // If any of these shared the workspace lane they would still be queued here.
    try {
      // The in-memory transport only queues microtasks. Release it on the next event loop turn.
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(order.sort()).toEqual(['bulk', 'quota'])
    } finally {
      releaseWorkspace()
      await Promise.all([workspace, bulk, quota])
      lanes.closeAll()
    }
    expect(order).toContain('workspace')
  })
})
