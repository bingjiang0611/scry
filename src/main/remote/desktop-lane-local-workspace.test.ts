import { describe, expect, it } from 'vitest'
import { DesktopLanes, laneForRequest, replayableRequest, type DesktopLaneEndpoint } from './desktop-lane'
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
    for (const method of ['inspectStart', 'validateBranch', 'tools']) {
      expect(laneForRequest({ ...read, method })).toBe('bulk')
    }
    // Only the App's own daemon has this lane; a paired device keeps bulk.
    expect(laneForRequest(read, 'network')).toBe('bulk')
    expect(laneForRequest({ op: 'usage', method: 'quotas' })).toBe('status')
    expect(laneForRequest({ op: 'workspaceSelection', method: 'setCwd' })).toBe('bulk')
  })

  it('can cancel an outstanding creation and never retries a sent mutation', async () => {
    const workspace = { intent: { kind: 'newWorktree' } }
    const create = { op: 'submit', detail: JSON.stringify({ workspace }) }
    const selection = (method: string) => ({ op: 'workspaceSelection', method })
    const cancel = selection('cancelStart')
    for (const mutation of [create, selection('prepare'), selection('configure'), selection('snapshot')]) {
      expect(laneForRequest(mutation)).toBe('long')
      expect(replayableRequest(mutation)).toBe(false)
    }
    expect(laneForRequest(create, 'network')).toBe('long')
    expect(laneForRequest({ op: 'submit', detail: JSON.stringify({ prompt: 'newWorktree' }) })).toBe('control')
    expect(laneForRequest(cancel)).toBe('control')
    expect(replayableRequest(cancel)).toBe(false)
    let release!: () => void
    let started!: () => void
    const active = new Promise<void>(resolve => { started = resolve })
    const held = new Promise<void>(resolve => { release = resolve })
    const order: string[] = []
    const lanes = new DesktopLanes(fakeLaneConnector(async ({ request }) => {
      const { op } = request as { op: string }
      if (op === 'submit') { started(); await held }
      order.push(op)
      return { ok: true }
    }))
    const call = (request: Record<string, unknown>) => lanes.request(laneForRequest(request), 'conn', { endpoint, request, replayable: false })
    const creation = call(create)
    await active
    const cancellation = call(cancel)
    try {
      await new Promise<void>(resolve => setImmediate(resolve))
      expect(order).toEqual(['workspaceSelection'])
    } finally {
      release()
      await Promise.all([creation, cancellation])
      lanes.closeAll()
    }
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
