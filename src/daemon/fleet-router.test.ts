import { describe, expect, it } from 'vitest'
import {
  createFleetRouter,
  FleetRouterError,
  isFleetOutcomeUnknown,
  type FleetCallContext,
  type FleetCallerSource,
  type FleetExecutionRight,
  type FleetRouterDeps,
  type FleetSyncedPlan,
  type FleetTransport,
  type FleetTransportPeer
} from './fleet-router'
import {
  createDesktopAuthority,
  createIphoneAuthority,
  createMcpAuthority,
  type FleetCallerAuthority,
  type FleetCallerWorkspace,
  type FleetScheduleTarget,
  type FleetSessionTarget
} from './fleet-policy'
import type { FleetRequest, Schedule } from '../shared/fleet'

const CALLER = { sessionKey: 'sess-1', providerSessionKey: 'prov-1', runId: 'run-1', hop: 0, grantId: 'grant-1' }
const WORKSPACE = { key: 'git:/repo/mine', cwd: '/repo/mine', repository: 'origin/mine' }

class FakeTransport implements FleetTransport {
  readonly localId: string
  readonly network: Map<string, FakeTransport>
  peerList: FleetTransportPeer[]
  handler?: (peerId: string, request: unknown) => Promise<unknown>
  calls: Array<{ peerId: string; request: unknown }> = []
  closed = false
  failNext?: 'throw' | 'garbage'
  delayMs = 0

  constructor(localId: string, network: Map<string, FakeTransport>, peers: FleetTransportPeer[] = []) {
    this.localId = localId
    this.network = network
    this.peerList = peers
    network.set(localId, this)
  }

  peers(): readonly FleetTransportPeer[] {
    return this.peerList
  }

  handle(handler: (peerId: string, request: unknown) => Promise<unknown>): void {
    this.handler = handler
  }

  async call(peerId: string, request: unknown): Promise<unknown> {
    this.calls.push({ peerId, request })
    if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs))
    if (this.failNext === 'throw') {
      this.failNext = undefined
      throw Object.assign(new Error('fleet_peer_offline'), { code: 'fleet_peer_offline' })
    }
    if (this.failNext === 'garbage') {
      this.failNext = undefined
      return { garbage: true }
    }
    const target = this.network.get(peerId)
    if (!target?.handler) throw Object.assign(new Error('fleet_peer_offline'), { code: 'fleet_peer_offline' })
    const wire = JSON.parse(JSON.stringify(request)) as unknown
    const reply = await target.handler(this.localId, wire)
    return JSON.parse(JSON.stringify(reply)) as unknown
  }

  close(): void {
    this.closed = true
  }

  async deliver(peerId: string, request: unknown): Promise<unknown> {
    if (!this.handler) throw new Error('no handler')
    return await this.handler(peerId, request)
  }
}

interface RecordedCall {
  label: string
  request: FleetRequest
  context: FleetCallContext
}

interface HarnessOptions {
  lookupSession?: (sessionKey: string) => Promise<FleetSessionTarget | null>
  lookupSchedule?: (scheduleId: string) => Promise<FleetScheduleTarget | null>
  lookupNotification?: (id: string) => Promise<{ scheduleId: string | null; runId: string | null; sessionKey: string | null } | null>
  schedulerResult?: (request: FleetRequest) => unknown
  executorResult?: (request: FleetRequest) => unknown
  resolveSessionMachine?: (sessionKey: string) => Promise<string | null>
  mapForwardedWorkspace?: (workspace: FleetCallerWorkspace) => FleetCallerWorkspace | null | Promise<FleetCallerWorkspace | null>
  plan?: (scheduleId: string) => Promise<FleetSyncedPlan | null>
  right?: (input: { scheduleId: string; runId?: string; machineId: string }) => Promise<FleetExecutionRight | null>
  trustPeer?: (peerId: string) => { id: string; label: string | null } | null
  executorThrows?: { code?: string; message: string }
  peers?: FleetTransportPeer[]
  transport?: FakeTransport
}

interface Harness {
  router: ReturnType<typeof createFleetRouter>
  transport: FakeTransport
  calls: RecordedCall[]
  peerCalls: Array<{ label: string; peer: { id: string; label: string | null }; request: unknown }>
  rightInputs: Array<{ scheduleId: string; runId?: string; machineId: string }>
}

function scheduleRecord(id: string, path = '/repo/mine', updatedAt = 2): Schedule {
  return {
    id,
    name: id,
    prompt: 'prompt',
    trigger: { kind: 'once', at: 1 },
    workspace: { kind: 'machine_paths', paths: { mac2: path } },
    placement: { mode: 'auto' },
    strict: false,
    models: { preferred: { provider: 'pi', model: 'm' }, fallbacks: [] },
    notification: { policy: 'never', channels: [] },
    overlap: 'skip',
    dependsOn: [],
    state: 'active',
    revision: 2,
    origin: { kind: 'user', surface: 'desktop' },
    createdAt: 1,
    updatedAt,
    nextRunAt: null
  }
}

function planFor(scheduleId: string, overrides: Partial<FleetSyncedPlan> = {}): FleetSyncedPlan {
  const schedule = overrides.schedule ?? scheduleRecord(scheduleId)
  return { id: schedule.id, revision: schedule.revision, state: schedule.state, workspace: schedule.workspace, schedule, complete: true, syncedAt: 10, sourceMachineId: 'mac1', ...overrides }
}

function rightFor(scheduleId: string, machineId = 'mac2', overrides: Partial<FleetExecutionRight> = {}): FleetExecutionRight {
  return { scheduleId, runId: null, machineId, revision: 2, grantedAt: 10, expiresAt: null, ...overrides }
}

function makeRouter(localId: string, network: Map<string, FakeTransport>, options: HarnessOptions = {}): Harness {
  const calls: RecordedCall[] = []
  const peerCalls: Harness['peerCalls'] = []
  const rightInputs: Harness['rightInputs'] = []
  const defaultPeers: FleetTransportPeer[] = localId === 'mac1'
    ? [{ id: 'mac2', label: 'mac2', online: true }]
    : [{ id: 'mac1', label: 'mac1', online: true }]
  const transport = options.transport ?? new FakeTransport(localId, network, options.peers ?? defaultPeers)
  const deps: FleetRouterDeps = {
    transport,
    machines: {
      handle: async (request, context) => {
        calls.push({ label: 'machines', request, context })
        return { handled: 'machines', op: request.op }
      },
      handlePeer: async (peer, request) => {
        peerCalls.push({ label: 'machines', peer, request })
        return { peer: peer.id, op: 'machines' }
      }
    },
    sync: {
      handlePeer: async (peer, request) => {
        peerCalls.push({ label: 'sync', peer, request })
        return { peer: peer.id, op: 'sync' }
      }
    },
    quorum: {
      handlePeer: async (peer, request) => {
        peerCalls.push({ label: 'quorum', peer, request })
        return { peer: peer.id, op: 'claim' }
      },
      executionRight: async (input) => {
        rightInputs.push(input)
        return options.right ? await options.right(input) : null
      }
    },
    plans: {
      localPlan: async (scheduleId) => (options.plan ? await options.plan(scheduleId) : null)
    },
    scheduler: {
      handle: async (request, context) => {
        calls.push({ label: 'scheduler', request, context })
        return options.schedulerResult ? options.schedulerResult(request) : { handled: 'scheduler', op: request.op }
      }
    },
    executor: {
      handle: async (request, context) => {
        calls.push({ label: 'executor', request, context })
        if (options.executorThrows) throw Object.assign(new Error(options.executorThrows.message), options.executorThrows.code ? { code: options.executorThrows.code } : {})
        return options.executorResult ? options.executorResult(request) : { handled: 'executor', op: request.op, source: context.source }
      }
    },
    ...(options.lookupSession ? { lookupSession: options.lookupSession } : {}),
    ...(options.lookupSchedule ? { lookupSchedule: options.lookupSchedule } : {}),
    ...(options.lookupNotification ? { lookupNotification: options.lookupNotification } : {}),
    ...(options.resolveSessionMachine ? { resolveSessionMachine: options.resolveSessionMachine } : {}),
    ...(options.mapForwardedWorkspace ? { mapForwardedWorkspace: options.mapForwardedWorkspace } : {}),
    ...(options.trustPeer ? { trustPeer: options.trustPeer } : {})
  }
  const router = createFleetRouter(deps)
  return { router, transport, calls, peerCalls, rightInputs }
}

function sourceOf(authority: FleetCallerAuthority | null | (() => Promise<FleetCallerAuthority | null>)): FleetCallerSource {
  return { resolve: typeof authority === 'function' ? authority : async () => authority }
}

function desktop(machineId = 'mac1'): FleetCallerAuthority {
  return createDesktopAuthority({ machineId })
}

function iphone(machineId = 'mac1'): FleetCallerAuthority {
  const authority = createIphoneAuthority({ deviceId: 'device-1', paired: true, machineId })
  if (!authority) throw new Error('iphone authority expected')
  return authority
}

function mcp(machineId = 'mac1', caps?: Parameters<typeof createMcpAuthority>[0]['caps'], caller = CALLER): FleetCallerAuthority {
  const authority = createMcpAuthority({ caller, workspace: WORKSPACE, machineId, ...(caps ? { caps } : {}) })
  if (!authority) throw new Error('mcp authority expected')
  return authority
}

function envelope(id: string, op: string, payload: unknown, proxy?: unknown): Record<string, unknown> {
  return { kind: 'fleet.rpc', version: 1, id, op, payload, ...(proxy !== undefined ? { proxy } : {}) }
}

function desktopProxy(machineId = 'mac1'): Record<string, unknown> {
  return { surface: 'desktop', origin: { kind: 'user', surface: 'desktop', machineId }, caps: ['machine.read', 'session.read', 'session.write', 'schedule.read', 'schedule.write', 'schedule.run', 'notification.read', 'notification.write'], hops: 1 }
}

async function expectFleetError(promise: Promise<unknown>, code: string): Promise<FleetRouterError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(FleetRouterError)
    const fleet = error as FleetRouterError
    expect(fleet.code).toBe(code)
    return fleet
  }
  throw new Error(`expected FleetRouterError ${code}`)
}

function network(): Map<string, FakeTransport> {
  return new Map()
}

describe('fleet router local FleetPort', () => {
  it('validates parameters and routes machine, schedule, notification and local session ops', async () => {
    const net = network()
    const h = makeRouter('mac1', net)
    const port = h.router.portFor(sourceOf(desktop()))
    await expect(port.request({ op: 'machine.list' })).resolves.toMatchObject({ handled: 'machines' })
    await expect(port.request({ op: 'schedule.list', limit: 5 })).resolves.toMatchObject({ handled: 'scheduler' })
    await expect(port.request({ op: 'notification.list', limit: 5 })).resolves.toMatchObject({ handled: 'scheduler' })
    await expect(port.request({ op: 'session.create', clientRequestId: 'c1', machineId: 'mac1', workspace: { kind: 'path', path: '/repo/mine' }, model: { provider: 'pi', model: 'm' }, prompt: 'hello' })).resolves.toMatchObject({ handled: 'executor', source: 'local' })
    expect(h.calls.map((call) => call.label)).toEqual(['machines', 'scheduler', 'scheduler', 'executor'])
    expect(h.calls[0].context).toMatchObject({ source: 'local', origin: { kind: 'user', surface: 'desktop', machineId: 'mac1' }, localId: 'mac1' })
    expect(h.calls[0].context.proxy).toBeUndefined()
    expect(h.transport.calls).toHaveLength(0)

    await expectFleetError(port.request({ op: 'schedule.list', caller: 'local_user' } as never), 'invalid_request')
    await expectFleetError(port.request({ op: 'schedule.list', origin: { kind: 'user', surface: 'desktop' } } as never), 'invalid_request')
    await expectFleetError(port.request({ op: 'bogus.op' } as never), 'invalid_request')
    expect(h.calls).toHaveLength(4)
  })

  it('re-resolves caller authority per call so revocation takes effect immediately', async () => {
    const net = network()
    const h = makeRouter('mac1', net)
    let current: FleetCallerAuthority | null = iphone()
    const port = h.router.portFor(sourceOf(() => Promise.resolve(current)))
    await expect(port.request({ op: 'machine.list' })).resolves.toMatchObject({ handled: 'machines' })
    current = null
    await expectFleetError(port.request({ op: 'machine.list' }), 'unauthorized')
    expect(h.calls).toHaveLength(1)

    current = createIphoneAuthority({ deviceId: 'device-1', paired: true, revoked: true })
    await expectFleetError(port.request({ op: 'machine.list' }), 'unauthorized')
  })

  it('enforces tier caps, workspace scope and paired machines before any module runs', async () => {
    const net = network()
    const h = makeRouter('mac1', net)
    const narrow = h.router.portFor(sourceOf(mcp('mac1', ['session.read'])))
    await expectFleetError(narrow.request({ op: 'machine.list' }), 'capability_denied')
    await expectFleetError(narrow.request({ op: 'schedule.list' }), 'capability_denied')
    expect(h.calls).toHaveLength(0)

    const full = h.router.portFor(sourceOf(mcp()))
    await expectFleetError(full.request({ op: 'session.create', clientRequestId: 'c1', machineId: 'mac1', workspace: { kind: 'path', path: '/repo/other' }, model: { provider: 'pi', model: 'm' }, prompt: 'hello' }), 'workspace_not_allowed')
    await expectFleetError(full.request({ op: 'machine.status', machineId: 'mac9' }), 'machine_not_paired')
    await expectFleetError(full.request({ op: 'session.create', clientRequestId: 'c1', machineId: 'mac9', workspace: { kind: 'path', path: '/repo/mine' }, model: { provider: 'pi', model: 'm' }, prompt: 'hello' }), 'machine_not_paired')
    expect(h.calls).toHaveLength(0)
    expect(h.transport.calls).toHaveLength(0)
  })

  it('binds MCP session targets to the caller workspace and filters list results', async () => {
    const net = network()
    const executorResult = (request: FleetRequest) => request.op === 'session.list'
      ? { sessions: [], nextCursor: null, total: 0 }
      : { handled: 'executor', op: request.op }
    const h = makeRouter('mac2', net, { executorResult })
    const routerH = makeRouter('mac1', net, {
      lookupSession: async (key) => (key === 'mine' ? { machineId: 'mac1', cwd: '/repo/mine/sub' } : key === 'other' ? { machineId: 'mac1', cwd: '/repo/other' } : null),
      executorResult
    })
    const port = routerH.router.portFor(sourceOf(mcp()))
    await expect(port.request({ op: 'session.read', sessionKey: 'mine', limit: 5 })).resolves.toMatchObject({ handled: 'executor' })
    await expectFleetError(port.request({ op: 'session.read', sessionKey: 'other', limit: 5 }), 'workspace_not_allowed')
    const remoteList = await port.request({ op: 'session.list', machineId: 'mac2', limit: 5 })
    expect(remoteList).toMatchObject({ sessions: [], nextCursor: null, total: 0 })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].request).toMatchObject({ op: 'session.list', machineId: 'mac2', scope: 'workspace', cwd: '/repo/mine' })
    expect(h.calls[0].context.proxy).toMatchObject({ peerId: 'mac1', surface: 'mcp' })
    const list = await port.request({ op: 'session.list', limit: 5 })
    expect(list).toMatchObject({ sessions: [], nextCursor: null, total: 0 })
    expect(routerH.calls.at(-1)?.request).toMatchObject({ op: 'session.list', scope: 'workspace', cwd: '/repo/mine' })
    expect(routerH.calls).toHaveLength(2)
  })

  it('verifies workspace containment before an MCP caller can mark notifications read or list them', async () => {
    const net = network()
    const h = makeRouter('mac1', net, {
      lookupSchedule: async (id) => ({ workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] }),
      lookupNotification: async (id) => (id === 'n-mine' ? { scheduleId: 'mine', runId: null, sessionKey: null } : id === 'n-other' ? { scheduleId: 'other', runId: null, sessionKey: null } : null),
      schedulerResult: (request) => {
        if (request.op === 'notification.list') {
          return { notifications: [{ id: 'n-mine', scheduleId: 'mine', sessionKey: null, readAt: null, createdAt: 2 }, { id: 'n-other', scheduleId: 'other', sessionKey: null, readAt: null, createdAt: 1 }], nextCursor: null, total: 2, unread: 2 }
        }
        if (request.op === 'notification.read') {
          return { notifications: request.ids.map((id) => ({ id, scheduleId: id === 'n-mine' ? 'mine' : 'other', sessionKey: null, readAt: null })) }
        }
        return { handled: 'scheduler', op: request.op }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    await expect(port.request({ op: 'notification.read', ids: ['n-mine'] })).resolves.toMatchObject({ notifications: [{ id: 'n-mine' }] })
    await expectFleetError(port.request({ op: 'notification.read', ids: ['n-other'] }), 'workspace_not_allowed')
    expect(h.calls).toHaveLength(1)
    await expect(port.request({ op: 'notification.list', limit: 5 })).resolves.toMatchObject({
      notifications: [{ id: 'n-mine' }],
      nextCursor: null,
      total: 1,
      unread: 1
    })

    const unwired = makeRouter('mac2', net)
    const unwiredPort = unwired.router.portFor(sourceOf(mcp('mac2')))
    await expectFleetError(unwiredPort.request({ op: 'notification.read', ids: ['n-mine'] }), 'target_not_allowed')
    expect(unwired.calls).toHaveLength(0)
  })

  it('scopes MCP notification pages by workspace before paginating and counting', async () => {
    const net = network()
    const note = (id: string, scheduleId: string, readAt: number | null, createdAt: number) => ({
      id, kind: 'agent', severity: 'info', title: id, body: '', scheduleId, runId: null, sessionKey: null,
      channels: ['center'], createdAt, readAt
    })
    const pages = new Map<string | undefined, unknown>([
      [undefined, {
        notifications: [note('n1', 'mine', null, 10), note('n2', 'mine', 5, 9)],
        nextCursor: 'host-2',
        total: 4,
        unread: 4
      }],
      ['host-2', {
        notifications: [note('n3', 'other', null, 8), note('n4', 'mine', null, 4)],
        nextCursor: null,
        total: 4,
        unread: 4
      }]
    ])
    const h = makeRouter('mac1', net, {
      lookupSchedule: async (id) => ({ workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] }),
      schedulerResult: (request) => {
        if (request.op !== 'notification.list') return { handled: 'scheduler', op: request.op }
        const page = pages.get('cursor' in request ? request.cursor : undefined)
        if (!page) throw new Error(`unexpected host cursor: ${'cursor' in request ? request.cursor : 'none'}`)
        return page
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'notification.list', limit: 2 }) as { nextCursor: string | null }
    expect(first).toMatchObject({
      notifications: [{ id: 'n1' }, { id: 'n2' }],
      total: 3,
      unread: 2
    })
    expect(typeof first.nextCursor).toBe('string')
    expect(first.nextCursor).not.toBe('host-2')
    const second = await port.request({ op: 'notification.list', limit: 2, cursor: first.nextCursor ?? undefined })
    expect(second).toMatchObject({ notifications: [{ id: 'n4' }], total: 3, unread: 2, nextCursor: null })
  })

  it('keeps later visible notifications when earlier host pages contain none', async () => {
    const net = network()
    const note = (id: string, scheduleId: string, createdAt: number) => ({
      id, kind: 'agent', severity: 'info', title: id, body: '', scheduleId, runId: null, sessionKey: null,
      channels: ['center'], createdAt, readAt: null
    })
    const h = makeRouter('mac1', net, {
      lookupSchedule: async (id) => ({ workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] }),
      schedulerResult: (request) => {
        if (request.op !== 'notification.list') return { handled: 'scheduler', op: request.op }
        const cursor = 'cursor' in request ? request.cursor : undefined
        if (cursor === undefined) {
          return { notifications: [note('n-ext', 'other', 10)], nextCursor: 'host-2', total: 2, unread: 2 }
        }
        return { notifications: [note('n-vis', 'mine', 9)], nextCursor: null, total: 2, unread: 2 }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    await expect(port.request({ op: 'notification.list', limit: 5 })).resolves.toMatchObject({
      notifications: [{ id: 'n-vis' }],
      total: 1,
      unread: 1,
      nextCursor: null
    })
  })

  it('applies unreadOnly after workspace scoping and keeps unread counts inside the workspace', async () => {
    const net = network()
    const note = (id: string, scheduleId: string, readAt: number | null, createdAt: number) => ({
      id, kind: 'agent', severity: 'info', title: id, body: '', scheduleId, runId: null, sessionKey: null,
      channels: ['center'], createdAt, readAt
    })
    const h = makeRouter('mac1', net, {
      lookupSchedule: async (id) => ({ workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] }),
      schedulerResult: (request) => {
        if (request.op !== 'notification.list') return { handled: 'scheduler', op: request.op }
        const cursor = 'cursor' in request ? request.cursor : undefined
        if (cursor === undefined) {
          return {
            notifications: [note('n1', 'mine', null, 10), note('n2', 'mine', 5, 9)],
            nextCursor: 'host-2',
            total: 4,
            unread: 4
          }
        }
        return {
          notifications: [note('n3', 'mine', null, 8), note('n-ext', 'other', null, 7)],
          nextCursor: null,
          total: 4,
          unread: 4
        }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'notification.list', unreadOnly: true, limit: 1 }) as { nextCursor: string | null }
    expect(first).toMatchObject({ notifications: [{ id: 'n1' }], total: 2, unread: 2 })
    expect(typeof first.nextCursor).toBe('string')
    await expect(port.request({
      op: 'notification.list',
      unreadOnly: true,
      limit: 1,
      cursor: first.nextCursor ?? undefined
    })).resolves.toMatchObject({ notifications: [{ id: 'n3' }], total: 2, unread: 2, nextCursor: null })
  })

  it('matches production notification since/before inclusive filters after workspace scoping', async () => {
    const net = network()
    const note = (id: string, scheduleId: string, readAt: number | null, createdAt: number) => ({
      id, kind: 'agent', severity: 'info', title: id, body: '', scheduleId, runId: null, sessionKey: null,
      channels: ['center'], createdAt, readAt
    })
    const pages = new Map<string | undefined, unknown>([
      [undefined, {
        notifications: [note('n10', 'mine', 5, 10), note('n9', 'mine', null, 9)],
        nextCursor: 'host-2',
        total: 5,
        unread: 5
      }],
      ['host-2', {
        notifications: [note('n8-ext', 'other', null, 8), note('n8', 'mine', null, 8), note('n7', 'mine', null, 7)],
        nextCursor: null,
        total: 5,
        unread: 5
      }]
    ])
    const h = makeRouter('mac1', net, {
      lookupSchedule: async (id) => ({ workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] }),
      schedulerResult: (request) => {
        if (request.op !== 'notification.list') return { handled: 'scheduler', op: request.op }
        return pages.get('cursor' in request ? request.cursor : undefined)
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'notification.list', since: 8, before: 9, limit: 1 }) as { nextCursor: string | null }
    expect(first).toMatchObject({
      notifications: [{ id: 'n9' }],
      total: 2,
      unread: 3
    })
    expect(typeof first.nextCursor).toBe('string')
    await expect(port.request({
      op: 'notification.list',
      since: 8,
      before: 9,
      limit: 1,
      cursor: first.nextCursor ?? undefined
    })).resolves.toMatchObject({ notifications: [{ id: 'n8' }], total: 2, unread: 3, nextCursor: null })
  })

  it('fails closed on malformed scoped notification pages without returning raw payloads', async () => {
    const visibleNote = {
      id: 'n1', kind: 'agent', severity: 'info', title: 'n1', body: '', scheduleId: 'mine', runId: null, sessionKey: null,
      channels: ['center'], createdAt: 1, readAt: null
    }
    const malformedPages: Array<(cursor: string | undefined) => unknown> = [
      (cursor) => cursor === undefined ? { notifications: { secret: 'other-workspace' }, nextCursor: null } : null,
      (cursor) => cursor === undefined ? 'raw-notification-secret' : null,
      (cursor) => cursor === undefined ? { notifications: [], nextCursor: 42 } : null,
      (cursor) => cursor === undefined
        ? { notifications: [visibleNote], nextCursor: 'host-2', total: 2, unread: 2 }
        : { notifications: 'raw-second-page-secret', nextCursor: null }
    ]
    for (const pageFor of malformedPages) {
      const h = makeRouter('mac1', network(), {
        lookupSchedule: async (id) => ({ workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] }),
        schedulerResult: (request) => {
          if (request.op !== 'notification.list') return { handled: 'scheduler', op: request.op }
          return pageFor('cursor' in request ? request.cursor : undefined)
        }
      })
      const port = h.router.portFor(sourceOf(mcp()))
      const error = await expectFleetError(port.request({ op: 'notification.list', limit: 5 }), 'handler_failed')
      expect(JSON.stringify(error)).not.toContain('secret')
    }
  })

  it('paginates notifications by stable key when the first page is marked read', async () => {
    const net = network()
    const note = (id: string, scheduleId: string, readAt: number | null, createdAt: number) => ({
      id, kind: 'agent', severity: 'info', title: id, body: '', scheduleId, runId: null, sessionKey: null,
      channels: ['center'], createdAt, readAt
    })
    let items = [note('n1', 'mine', null, 10), note('n2', 'mine', null, 9), note('n3', 'mine', null, 8), note('n-ext', 'other', null, 11)]
    const h = makeRouter('mac1', net, {
      lookupSchedule: async (id) => ({ workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] }),
      schedulerResult: (request) => {
        if (request.op !== 'notification.list') return { handled: 'scheduler', op: request.op }
        return { notifications: items, nextCursor: null, total: items.length, unread: items.length }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'notification.list', unreadOnly: true, limit: 1 }) as { nextCursor: string | null }
    expect(first).toMatchObject({ notifications: [{ id: 'n1' }], total: 3, unread: 3 })
    expect(typeof first.nextCursor).toBe('string')
    items = items.map((item) => item.id === 'n1' ? { ...item, readAt: 5 } : item)
    const second = await port.request({
      op: 'notification.list',
      unreadOnly: true,
      limit: 1,
      cursor: first.nextCursor ?? undefined
    }) as { nextCursor: string | null }
    expect(second).toMatchObject({ notifications: [{ id: 'n2' }], total: 2, unread: 2 })
    expect(typeof second.nextCursor).toBe('string')
    await expect(port.request({
      op: 'notification.list',
      unreadOnly: true,
      limit: 1,
      cursor: second.nextCursor ?? undefined
    })).resolves.toMatchObject({ notifications: [{ id: 'n3' }], total: 2, unread: 2, nextCursor: null })
  })

  it('paginates notifications by stable key when newer rows are inserted', async () => {
    const net = network()
    const note = (id: string, scheduleId: string, createdAt: number) => ({
      id, kind: 'agent', severity: 'info', title: id, body: '', scheduleId, runId: null, sessionKey: null,
      channels: ['center'], createdAt, readAt: null
    })
    let items = [note('n1', 'mine', 10), note('n2', 'mine', 9)]
    const h = makeRouter('mac1', net, {
      lookupSchedule: async (id) => ({ workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] }),
      schedulerResult: (request) => {
        if (request.op !== 'notification.list') return { handled: 'scheduler', op: request.op }
        return { notifications: items, nextCursor: null, total: items.length, unread: items.length }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'notification.list', limit: 1 }) as { nextCursor: string | null }
    expect(first).toMatchObject({ notifications: [{ id: 'n1' }], total: 2, unread: 2 })
    items = [note('n4', 'mine', 11), ...items]
    await expect(port.request({
      op: 'notification.list',
      limit: 1,
      cursor: first.nextCursor ?? undefined
    })).resolves.toMatchObject({ notifications: [{ id: 'n2' }], total: 3, unread: 3, nextCursor: null })
  })

  it('scopes, paginates, counts and marks remote schedule notifications read only on exact same-plan proof', async () => {
    const net = network()
    const note = (id: string, scheduleId: string, runId: string | null, sessionKey: string | null, readAt: number | null, createdAt: number) => ({
      id, kind: 'agent', severity: 'info', title: id, body: '', scheduleId, runId, sessionKey,
      channels: ['center'], createdAt, readAt
    })
    const notes = [
      note('n-local', 'mine', null, null, null, 30),
      note('n-remote', 'mine', 'run-remote', 'remote-sess', null, 25),
      note('n-wrong-run', 'mine', 'run-remote', 'wrong-run-sess', null, 20),
      note('n-other', 'other', 'run-other', 'other-schedule-sess', null, 15),
      note('n-remote-read', 'mine', 'run-remote', 'remote-sess', 5, 10)
    ]
    const sessions: Record<string, FleetSessionTarget> = {
      'remote-sess': { machineId: 'mac2', cwd: null, scheduleId: 'mine', runId: 'run-remote' },
      'wrong-run-sess': { machineId: 'mac2', cwd: null, scheduleId: 'mine', runId: 'run-other' },
      'other-schedule-sess': { machineId: 'mac2', cwd: null, scheduleId: 'other', runId: 'run-other' }
    }
    const h = makeRouter('mac1', net, {
      lookupSchedule: async (id) => ({ workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] }),
      lookupSession: async (key) => sessions[key] ?? null,
      lookupNotification: async (id) => {
        const row = notes.find((entry) => entry.id === id)
        return row ? { scheduleId: row.scheduleId, runId: row.runId, sessionKey: row.sessionKey } : null
      },
      schedulerResult: (request) => {
        if (request.op === 'notification.list') {
          return { notifications: notes, nextCursor: null, total: notes.length, unread: notes.length }
        }
        if (request.op === 'notification.read') {
          return { notifications: notes.filter((entry) => request.ids.includes(entry.id)) }
        }
        return { handled: 'scheduler', op: request.op }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'notification.list', limit: 2 }) as { nextCursor: string | null }
    expect(first).toMatchObject({ notifications: [{ id: 'n-local' }, { id: 'n-remote' }], total: 3, unread: 2 })
    expect(typeof first.nextCursor).toBe('string')
    await expect(port.request({
      op: 'notification.list',
      limit: 2,
      cursor: first.nextCursor ?? undefined
    })).resolves.toMatchObject({ notifications: [{ id: 'n-remote-read' }], total: 3, unread: 2, nextCursor: null })

    const before = h.calls.length
    await expect(port.request({ op: 'notification.read', ids: ['n-remote'] })).resolves.toMatchObject({
      notifications: [{ id: 'n-remote' }]
    })
    expect(h.calls).toHaveLength(before + 1)
    expect(h.calls.at(-1)?.request).toMatchObject({ op: 'notification.read', ids: ['n-remote'] })

    for (const id of ['n-wrong-run', 'n-other']) {
      await expectFleetError(port.request({ op: 'notification.read', ids: [id] }), 'workspace_not_allowed')
    }
    expect(h.calls).toHaveLength(before + 1)
    // Direct session authorization still requires a verifiable local session workspace.
    await expectFleetError(port.request({ op: 'session.read', sessionKey: 'remote-sess', limit: 5 }), 'workspace_not_allowed')
  })

  it('paginates schedules by stable key when a newer schedule is inserted', async () => {
    const net = network()
    let schedules = [
      scheduleRecord('s1', '/repo/mine', 10),
      scheduleRecord('s2', '/repo/mine', 9),
      scheduleRecord('s3', '/repo/mine', 8),
      scheduleRecord('ext', '/repo/other', 11)
    ]
    const h = makeRouter('mac1', net, {
      schedulerResult: (request) => {
        if (request.op !== 'schedule.list') return { handled: 'scheduler', op: request.op }
        return { schedules, nextCursor: null, total: schedules.length }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'schedule.list', limit: 1 }) as { nextCursor: string | null }
    expect(first).toMatchObject({ schedules: [{ id: 's1' }], total: 3 })
    schedules = [scheduleRecord('s4', '/repo/mine', 12), ...schedules]
    await expect(port.request({
      op: 'schedule.list',
      limit: 1,
      cursor: first.nextCursor ?? undefined
    })).resolves.toMatchObject({ schedules: [{ id: 's2' }], total: 4, nextCursor: expect.any(String) })
  })

  it('paginates sessions by stable session-ledger anchor when a session is inserted ahead', async () => {
    const net = network()
    let sessions = [
      { sessionKey: 's1', cwd: '/repo/mine/sub' },
      { sessionKey: 's2', cwd: '/repo/mine' },
      { sessionKey: 's3', cwd: '/repo/mine' },
      { sessionKey: 's-ext', cwd: '/repo/other' }
    ]
    const h = makeRouter('mac1', net, {
      executorResult: (request) => {
        if (request.op !== 'session.list') return { handled: 'executor', op: request.op }
        return { sessions, nextCursor: null, total: sessions.length }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'session.list', limit: 1 }) as { nextCursor: string | null }
    expect(first).toMatchObject({ sessions: [{ sessionKey: 's1' }], total: 3 })
    sessions = [{ sessionKey: 's0', cwd: '/repo/mine' }, ...sessions]
    await expect(port.request({
      op: 'session.list',
      limit: 1,
      cursor: first.nextCursor ?? undefined
    })).resolves.toMatchObject({ sessions: [{ sessionKey: 's2' }], total: 4, nextCursor: expect.any(String) })
  })

  it('fails explicitly when a session cursor anchor disappears', async () => {
    const net = network()
    let sessions = [
      { sessionKey: 's1', cwd: '/repo/mine/sub' },
      { sessionKey: 's2', cwd: '/repo/mine' }
    ]
    const h = makeRouter('mac1', net, {
      executorResult: (request) => {
        if (request.op !== 'session.list') return { handled: 'executor', op: request.op }
        return { sessions, nextCursor: null, total: sessions.length }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'session.list', limit: 1 }) as { nextCursor: string | null }
    sessions = sessions.filter((session) => session.sessionKey !== 's1')
    const error = await expectFleetError(port.request({
      op: 'session.list',
      limit: 1,
      cursor: first.nextCursor ?? undefined
    }), 'invalid_request')
    expect(error.message).toBe('invalid_cursor')
    await expectFleetError(port.request({ op: 'session.list', cursor: 'not-a-scoped-cursor' }), 'invalid_request')
  })

  it('keeps session cursors compact for long session keys', async () => {
    const net = network()
    const longKey = 'a'.repeat(512)
    const h = makeRouter('mac1', net, {
      executorResult: (request) => {
        if (request.op !== 'session.list') return { handled: 'executor', op: request.op }
        return {
          sessions: [{ sessionKey: longKey, cwd: '/repo/mine' }, { sessionKey: 's2', cwd: '/repo/mine' }],
          nextCursor: null,
          total: 2
        }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'session.list', limit: 1 }) as { nextCursor: string | null }
    expect(first).toMatchObject({ sessions: [{ sessionKey: longKey }], total: 2 })
    expect(first.nextCursor).toEqual(expect.any(String))
    expect(first.nextCursor!.length).toBeLessThanOrEqual(512)
    await expect(port.request({
      op: 'session.list',
      limit: 1,
      cursor: first.nextCursor ?? undefined
    })).resolves.toMatchObject({ sessions: [{ sessionKey: 's2' }], total: 2, nextCursor: null })
  })

  it('fails closed when authorized scoped rows lack stable key fields', async () => {
    const cases: Array<{ op: 'notification.list' | 'schedule.list' | 'session.list'; result: unknown }> = [
      {
        op: 'notification.list',
        result: { notifications: [{ id: 'n1', kind: 'agent', severity: 'info', title: 'n1', body: '', scheduleId: 'mine', runId: null, sessionKey: null, channels: ['center'], createdAt: 'bad', readAt: null }], nextCursor: null, total: 1, unread: 1 }
      },
      {
        op: 'schedule.list',
        result: { schedules: [{ ...scheduleRecord('s1', '/repo/mine'), updatedAt: 'bad' }], nextCursor: null, total: 1 }
      },
      {
        op: 'session.list',
        result: { sessions: [{ cwd: '/repo/mine' }], nextCursor: null, total: 1 }
      }
    ]
    for (const item of cases) {
      const h = makeRouter('mac1', network(), {
        lookupSchedule: async () => ({ workspaceRefs: [{ kind: 'path', path: '/repo/mine' }] }),
        schedulerResult: (request) => request.op === item.op ? item.result : { handled: 'scheduler', op: request.op },
        executorResult: (request) => request.op === item.op ? item.result : { handled: 'executor', op: request.op }
      })
      const port = h.router.portFor(sourceOf(mcp()))
      await expectFleetError(port.request({ op: item.op, limit: 5 } as never), 'handler_failed')
    }
  })

  it('looks up each notification schedule or session once per request', async () => {
    const net = network()
    const note = (id: string, scheduleId: string | null, sessionKey: string | null, createdAt: number) => ({
      id, kind: 'agent', severity: 'info', title: id, body: '', scheduleId, runId: null, sessionKey,
      channels: ['center'], createdAt, readAt: null
    })
    let scheduleLookups = 0
    let sessionLookups = 0
    const h = makeRouter('mac1', net, {
      lookupSchedule: async (id) => {
        scheduleLookups += 1
        return { workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] }
      },
      lookupSession: async () => {
        sessionLookups += 1
        return { machineId: 'mac1', cwd: '/repo/mine' }
      },
      schedulerResult: (request) => request.op === 'notification.list'
        ? {
            notifications: [
              note('n1', 'mine', null, 10),
              note('n2', 'mine', null, 9),
              note('n3', null, 'sess-mine', 8),
              note('n4', null, 'sess-mine', 7)
            ],
            nextCursor: null,
            total: 4,
            unread: 4
          }
        : { handled: 'scheduler', op: request.op }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    await expect(port.request({ op: 'notification.list', limit: 4 })).resolves.toMatchObject({
      notifications: [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }, { id: 'n4' }],
      total: 4,
      unread: 4,
      nextCursor: null
    })
    expect(scheduleLookups).toBe(1)
    expect(sessionLookups).toBe(1)
  })

  it('scopes MCP schedules before paginating across host pages', async () => {
    const net = network()
    const h = makeRouter('mac1', net, {
      schedulerResult: (request) => {
        if (request.op !== 'schedule.list') return { handled: 'scheduler', op: request.op }
        const cursor = 'cursor' in request ? request.cursor : undefined
        if (cursor === undefined) {
          return { schedules: [scheduleRecord('s1', '/repo/mine')], nextCursor: 'host-2', total: 3 }
        }
        return {
          schedules: [scheduleRecord('ext', '/repo/other'), scheduleRecord('s2', '/repo/mine')],
          nextCursor: null,
          total: 3
        }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'schedule.list', limit: 1 }) as { nextCursor: string | null }
    expect(first).toMatchObject({ schedules: [{ id: 's1' }], total: 2 })
    expect(typeof first.nextCursor).toBe('string')
    await expect(port.request({ op: 'schedule.list', limit: 1, cursor: first.nextCursor ?? undefined })).resolves.toMatchObject({
      schedules: [{ id: 's2' }],
      total: 2,
      nextCursor: null
    })
  })

  it('scopes MCP session lists before paginating across host pages', async () => {
    const net = network()
    const h = makeRouter('mac1', net, {
      executorResult: (request) => {
        if (request.op !== 'session.list') return { handled: 'executor', op: request.op }
        const cursor = 'cursor' in request ? request.cursor : undefined
        if (cursor === undefined) {
          return {
            sessions: [{ sessionKey: 's1', cwd: '/repo/mine/sub' }],
            nextCursor: 'host-2',
            total: 3
          }
        }
        return {
          sessions: [{ sessionKey: 's-ext', cwd: '/repo/other' }, { sessionKey: 's2', cwd: '/repo/mine' }],
          nextCursor: null,
          total: 3
        }
      }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'session.list', limit: 1 }) as { nextCursor: string | null }
    expect(first).toMatchObject({ sessions: [{ sessionKey: 's1' }], total: 2 })
    expect(typeof first.nextCursor).toBe('string')
    await expect(port.request({ op: 'session.list', limit: 1, cursor: first.nextCursor ?? undefined })).resolves.toMatchObject({
      sessions: [{ sessionKey: 's2' }],
      total: 2,
      nextCursor: null
    })
  })

  it('fails closed when a scoped host list cursor does not advance', async () => {
    const net = network()
    const h = makeRouter('mac1', net, {
      lookupSchedule: async () => ({ workspaceRefs: [{ kind: 'path', path: '/repo/mine' }] }),
      schedulerResult: (request) => request.op === 'notification.list'
        ? {
            notifications: [{ id: 'n1', scheduleId: 'mine', sessionKey: null, readAt: null, createdAt: 1 }],
            nextCursor: 'stuck',
            total: 1,
            unread: 1
          }
        : { handled: 'scheduler', op: request.op }
    })
    const port = h.router.portFor(sourceOf(mcp()))
    await expectFleetError(port.request({ op: 'notification.list', limit: 5 }), 'handler_failed')
  })

  it('applies MCP schedule workspace checks through the schedule lookup', async () => {
    const net = network()
    const h = makeRouter('mac1', net, {
      lookupSchedule: async (id) => ({ workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] })
    })
    const port = h.router.portFor(sourceOf(mcp()))
    await expect(port.request({ op: 'schedule.get', scheduleId: 'mine' })).resolves.toMatchObject({ handled: 'scheduler' })
    await expectFleetError(port.request({ op: 'schedule.get', scheduleId: 'other' }), 'workspace_not_allowed')
    await expectFleetError(port.request({ op: 'schedule.run', scheduleId: 'other', clientRequestId: 'r1' }), 'workspace_not_allowed')
    expect(h.calls).toHaveLength(1)
  })
})

describe('fleet router remote session forwarding', () => {
  it('forwards session ops to the target machine under a trusted proxy identity without re-forwarding', async () => {
    const net = network()
    const mac1 = makeRouter('mac1', net, { resolveSessionMachine: async (key) => (key === 'remote-sess' ? 'mac2' : null) })
    const mac2 = makeRouter('mac2', net, { resolveSessionMachine: async () => 'mac3' })
    const port = mac1.router.portFor(sourceOf(desktop()))
    const created = await port.request({ op: 'session.create', clientRequestId: 'c1', machineId: 'mac2', workspace: { kind: 'path', path: '/repo/mine' }, model: { provider: 'pi', model: 'm' }, prompt: 'hello' })
    expect(created).toMatchObject({ handled: 'executor', source: 'peer' })
    expect(mac1.transport.calls).toHaveLength(1)
    const sent = mac1.transport.calls[0].request as Record<string, unknown>
    expect(sent).toMatchObject({ kind: 'fleet.rpc', version: 1, op: 'session.create', proxy: { surface: 'desktop', origin: { kind: 'user', surface: 'desktop', machineId: 'mac1' }, hops: 1 } })
    expect(mac2.calls).toHaveLength(1)
    expect(mac2.calls[0].context).toMatchObject({ source: 'peer', localId: 'mac2', peerId: 'mac1', proxy: { peerId: 'mac1', surface: 'desktop', origin: { kind: 'user', surface: 'desktop', machineId: 'mac1' }, hop: 1 } })

    const read = await port.request({ op: 'session.read', sessionKey: 'remote-sess', limit: 5 })
    expect(read).toMatchObject({ handled: 'executor', source: 'peer' })
    // The target never forwards onward, even when its session catalog points elsewhere.
    expect(mac2.transport.calls).toHaveLength(0)
    expect(mac2.calls).toHaveLength(2)
    expect(mac2.calls[1].context.peerId).toBe('mac1')
  })

  it('keeps iphone origin and caller ceiling on ordinary remote sessions', async () => {
    const net = network()
    const mac1 = makeRouter('mac1', net, { resolveSessionMachine: async () => 'mac2' })
    const mac2 = makeRouter('mac2', net)
    const port = mac1.router.portFor(sourceOf(iphone()))
    await expect(port.request({ op: 'session.read', sessionKey: 'remote-sess', limit: 5 })).resolves.toMatchObject({ handled: 'executor', source: 'peer' })
    expect(mac2.calls[0].context.authority.surface).toBe('iphone')
    expect(mac2.calls[0].context.origin).toEqual({ kind: 'user', surface: 'iphone', machineId: 'mac1' })
    expect(mac2.calls[0].context.proxy).toMatchObject({ surface: 'iphone', hop: 1 })
    const sent = mac1.transport.calls[0].request as Record<string, unknown>
    expect((sent.proxy as Record<string, unknown>).deviceId).toBeUndefined()
    await expectFleetError(port.request({ op: 'session.send', sessionKey: 'remote-sess', message: 'hi', clientRequestId: 'm1' }), 'capability_denied')
    expect(mac1.transport.calls).toHaveLength(1)
  })

  it('keeps MCP remote sessions inside the caller workspace and respects hop limits', async () => {
    const net = network()
    const lookup = async (key: string) => ({ machineId: 'mac2', cwd: key === 'mine' ? '/repo/mine' : '/repo/other' })
    const mac1 = makeRouter('mac1', net, { resolveSessionMachine: async () => 'mac2', lookupSession: lookup })
    const mac2 = makeRouter('mac2', net, { lookupSession: lookup })
    const proof = { callerProvider: 'claude', permissionMode: 'default' } as const
    const port = mac1.router.portFor(sourceOf({ ...mcp(), ...proof }))
    await expect(port.request({ op: 'session.send', sessionKey: 'mine', message: 'hi', clientRequestId: 'm1' })).resolves.toMatchObject({ handled: 'executor', source: 'peer' })
    expect(mac2.calls[0].context.proxy).toMatchObject({ surface: 'mcp', workspace: WORKSPACE, hop: 1 })
    expect(mac2.calls[0].context.authority.agent).toMatchObject({ sessionKey: 'sess-1', runId: 'run-1', hop: 1 })
    expect(mac2.calls[0].context.authority).toMatchObject(proof)
    await expectFleetError(port.request({ op: 'session.send', sessionKey: 'other-workspace', message: 'hi', clientRequestId: 'm2' }), 'workspace_not_allowed')
    expect(mac2.calls).toHaveLength(1)

    const maxed = mcp('mac1', undefined, { ...CALLER, hop: 3 })
    const maxedPort = mac1.router.portFor(sourceOf({ ...maxed, ...proof }))
    await expectFleetError(maxedPort.request({ op: 'session.send', sessionKey: 'mine', message: 'hi', clientRequestId: 'm3' }), 'hop_limit_exceeded')
    expect(mac1.transport.calls).toHaveLength(1)
  })

  it('validates remote MCP session lists against the target machine without re-filtering by the caller workspace', async () => {
    const net = network()
    const remoteWorkspace = { key: 'git:/remote/repo', cwd: '/remote/repo', repository: 'origin/mine' }
    const mac2 = makeRouter('mac2', net, {
      mapForwardedWorkspace: (workspace) => workspace.repository === 'origin/mine' ? remoteWorkspace : null,
      executorResult: (request) => {
        if (request.op !== 'session.list') return { handled: 'executor', op: request.op }
        return {
          sessions: [
            { sessionKey: 'b2', cwd: '/remote/repo/sub', machineId: 'mac2' },
            { sessionKey: 'b1', cwd: '/remote/repo', machineId: 'mac2' },
            { sessionKey: 'b-hidden', cwd: '/remote/other', machineId: 'mac2' }
          ],
          nextCursor: null,
          total: 3
        }
      }
    })
    const mac1 = makeRouter('mac1', net)
    const port = mac1.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'session.list', machineId: 'mac2', limit: 1 }) as {
      sessions: Array<{ sessionKey: string; cwd: string; machineId: string }>
      nextCursor: string | null
      total: number
    }
    expect(first).toMatchObject({
      sessions: [{ sessionKey: 'b1', cwd: '/remote/repo', machineId: 'mac2' }],
      total: 2,
      nextCursor: expect.any(String)
    })
    expect(mac2.calls[0].request).toMatchObject({ op: 'session.list', machineId: 'mac2', scope: 'workspace', cwd: '/remote/repo' })
    await expect(port.request({
      op: 'session.list',
      machineId: 'mac2',
      limit: 1,
      cursor: first.nextCursor ?? undefined
    })).resolves.toMatchObject({
      sessions: [{ sessionKey: 'b2', cwd: '/remote/repo/sub', machineId: 'mac2' }],
      total: 2,
      nextCursor: null
    })
  })

  it('walks a peer scoped session cursor before applying caller pagination', async () => {
    const net = network()
    const remoteWorkspace = { key: 'git:/remote/repo', cwd: '/remote/repo', repository: 'origin/mine' }
    const rows = Array.from({ length: 101 }, (_, index) => ({
      sessionKey: `session-${String(index).padStart(3, '0')}`,
      cwd: '/remote/repo',
      machineId: 'mac2'
    }))
    makeRouter('mac2', net, {
      mapForwardedWorkspace: () => remoteWorkspace,
      executorResult: (request) => request.op === 'session.list'
        ? { sessions: rows, nextCursor: null, total: rows.length }
        : { handled: 'executor', op: request.op }
    })
    const mac1 = makeRouter('mac1', net)
    const port = mac1.router.portFor(sourceOf(mcp()))
    const keys: string[] = []
    const pageSizes: number[] = []
    let cursor: string | undefined
    for (let guard = 0; guard < 10; guard += 1) {
      const page = await port.request({
        op: 'session.list',
        machineId: 'mac2',
        limit: 50,
        ...(cursor !== undefined ? { cursor } : {})
      }) as { sessions: Array<{ sessionKey: string }>; nextCursor: string | null; total: number }
      expect(page.total).toBe(101)
      keys.push(...page.sessions.map((session) => session.sessionKey))
      pageSizes.push(page.sessions.length)
      if (page.nextCursor === null) break
      cursor = page.nextCursor
    }
    expect(pageSizes).toEqual([50, 50, 1])
    expect(keys).toEqual(rows.map((row) => row.sessionKey))
  })

  it('walks a legacy remote peer cursor and still returns a validated caller-scoped page', async () => {
    const net = network()
    const mac2 = makeRouter('mac2', net)
    const rawCursor = Buffer.from('100:b2').toString('base64url')
    mac2.transport.handler = async (_peerId, raw) => {
      const request = raw as { id: string; payload: { cursor?: string } }
      const result = request.payload.cursor === undefined
        ? {
            sessions: [{ sessionKey: 'b2', cwd: '/remote/repo', machineId: 'mac2' }],
            nextCursor: rawCursor,
            total: 2
          }
        : {
            sessions: [{ sessionKey: 'b1', cwd: '/remote/repo', machineId: 'mac2' }],
            nextCursor: null,
            total: 2
          }
      return { kind: 'fleet.rpc.reply', version: 1, id: request.id, ok: true, result }
    }
    const mac1 = makeRouter('mac1', net)
    const port = mac1.router.portFor(sourceOf(mcp()))
    const first = await port.request({ op: 'session.list', machineId: 'mac2', limit: 1 }) as {
      sessions: Array<{ sessionKey: string }>
      nextCursor: string | null
      total: number
    }
    expect(first).toMatchObject({ sessions: [{ sessionKey: 'b1' }], total: 2, nextCursor: expect.any(String) })
    expect(first.nextCursor).not.toBe(rawCursor)
    await expect(port.request({
      op: 'session.list',
      machineId: 'mac2',
      limit: 1,
      cursor: first.nextCursor ?? undefined
    })).resolves.toMatchObject({
      sessions: [{ sessionKey: 'b2' }],
      total: 2,
      nextCursor: null
    })
  })

  it('fails closed when a remote session page has wrong-machine or unmapped-path rows', async () => {
    const net = network()
    const mac2 = makeRouter('mac2', net)
    const mac1 = makeRouter('mac1', net)
    const port = mac1.router.portFor(sourceOf(mcp()))
    const respond = (result: unknown) => {
      mac2.transport.handler = async (_peerId, raw) => ({
        kind: 'fleet.rpc.reply',
        version: 1,
        id: (raw as { id: string }).id,
        ok: true,
        result
      })
    }
    respond({ sessions: [{ sessionKey: 'wrong', cwd: '/remote/repo', machineId: 'mac1' }], nextCursor: null, total: 1 })
    await expectFleetError(port.request({ op: 'session.list', machineId: 'mac2', limit: 5 }), 'workspace_not_allowed')
    respond({ sessions: [{ sessionKey: 'relative', cwd: 'remote/repo', machineId: 'mac2' }], nextCursor: null, total: 1 })
    await expectFleetError(port.request({ op: 'session.list', machineId: 'mac2', limit: 5 }), 'workspace_not_allowed')
    respond({ sessions: [{ sessionKey: 'unnormalized', cwd: '/remote/repo/../other', machineId: 'mac2' }], nextCursor: null, total: 1 })
    await expectFleetError(port.request({ op: 'session.list', machineId: 'mac2', limit: 5 }), 'workspace_not_allowed')
    respond('raw-remote-secret')
    await expectFleetError(port.request({ op: 'session.list', machineId: 'mac2', limit: 5 }), 'handler_failed')
  })

  it('refuses unpaired, offline or unknown remote targets', async () => {
    const net = network()
    const mac1 = makeRouter('mac1', net)
    const port = mac1.router.portFor(sourceOf(desktop()))
    await expectFleetError(port.request({ op: 'session.create', clientRequestId: 'c1', machineId: 'mac9', workspace: { kind: 'path', path: '/repo/mine' }, model: { provider: 'pi', model: 'm' }, prompt: 'hello' }), 'machine_not_paired')
    mac1.transport.peerList = [{ id: 'mac2', label: 'mac2', online: false }]
    await expectFleetError(port.request({ op: 'session.create', clientRequestId: 'c1', machineId: 'mac2', workspace: { kind: 'path', path: '/repo/mine' }, model: { provider: 'pi', model: 'm' }, prompt: 'hello' }), 'machine_unavailable')
    expect(mac1.transport.calls).toHaveLength(0)
  })
})

const ALL_CAPS = ['machine.read', 'session.read', 'session.write', 'schedule.read', 'schedule.write', 'schedule.run', 'notification.read', 'notification.write']

function mcpProxy(overrides: Record<string, unknown> = {}, agentOverrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    surface: 'mcp',
    origin: { kind: 'agent', sessionKey: 'sess-1' },
    caps: ALL_CAPS,
    workspace: WORKSPACE,
    agent: { sessionKey: 'sess-1', runId: 'run-1', hop: 0, grantId: 'g', ...agentOverrides },
    hops: 1,
    ...overrides
  }
}

function replyError(reply: unknown, code: string): void {
  expect(reply).toMatchObject({ kind: 'fleet.rpc.reply', version: 1, ok: false, error: { code } })
}

describe('fleet router inbound fleetPeer RPC', () => {
  it('refuses old MCP follow-ups without provider or mode while keeping remote reads available', async () => {
    const net = network()
    const source = makeRouter('mac1', net)
    const target = makeRouter('mac2', net, {
      lookupSession: async () => ({ machineId: 'mac2', cwd: WORKSPACE.cwd })
    })
    const send = { op: 'session.send', machineId: 'mac2', sessionKey: 'owned', message: 'follow', clientRequestId: 'c1' }
    await expectFleetError(source.router.callPeer('mac2', { op: send.op, payload: send, authority: mcp() }),
      'cross_provider_permission_unsupported')
    expect(source.transport.calls).toHaveLength(0)
    for (const proof of [{ permissionMode: 'default' }, { callerProvider: 'claude' }, {}]) {
      replyError(await target.transport.deliver('mac1', envelope('old', send.op, send, mcpProxy(proof))),
        'cross_provider_permission_unsupported')
    }
    expect(target.calls).toHaveLength(0)
    const read = { op: 'session.read', machineId: 'mac2', sessionKey: 'owned' }
    await expect(target.transport.deliver('mac1', envelope('read', read.op, read, mcpProxy())))
      .resolves.toMatchObject({ ok: true })
  })

  it('checks MCP permission effects before forwarding and at the paired session creator', async () => {
    const net = network()
    const source = makeRouter('mac1', net)
    const target = makeRouter('mac2', net)
    const authority = { ...mcp(), callerProvider: 'opencode' as const, permissionMode: 'default' as const }
    const port = source.router.portFor(sourceOf(authority))
    const wider = {
      op: 'session.create' as const, clientRequestId: 's1', machineId: 'mac2',
      workspace: { kind: 'path' as const, path: WORKSPACE.cwd },
      model: { provider: 'codex' as const, model: 'm' }, prompt: 'task'
    }
    await expectFleetError(port.request(wider), 'permission_wider_than_caller')
    await expectFleetError(port.request({ ...wider, callerProvider: 'codex' } as never), 'invalid_request')
    expect(source.transport.calls).toHaveLength(0)

    const compatible = { ...wider, model: { provider: 'qoder' as const, model: 'm' } }
    for (const proof of [{ permissionMode: 'default' }, { callerProvider: 'opencode' }, {}]) {
      replyError(await target.transport.deliver('mac1', envelope('old', compatible.op, compatible, mcpProxy(proof))),
        'cross_provider_permission_unsupported')
    }
    const trusted = mcpProxy({ callerProvider: 'opencode', permissionMode: 'default' })
    replyError(await target.transport.deliver('mac1', envelope('wide', wider.op, wider, trusted)),
      'permission_wider_than_caller')
    expect(target.calls).toHaveLength(0)

    await expect(port.request(compatible)).resolves.toMatchObject({ handled: 'executor', source: 'peer' })
    expect(target.calls).toHaveLength(1)
    expect(target.calls[0].context.authority).toMatchObject({ callerProvider: 'opencode', permissionMode: 'default' })
  })

  it('routes machine/sync/claim RPC strictly by prefix to their modules', async () => {
    const net = network()
    const h = makeRouter('mac1', net)
    await expect(h.transport.deliver('mac2', envelope('i1', 'machine.status', { machineId: 'mac1' }))).resolves.toMatchObject({ ok: true, result: { peer: 'mac2', op: 'machines' } })
    await expect(h.transport.deliver('mac2', envelope('i2', 'sync.pull', { cursor: 0 }))).resolves.toMatchObject({ ok: true, result: { peer: 'mac2', op: 'sync' } })
    await expect(h.transport.deliver('mac2', envelope('i3', 'claim.acquire', { occurrenceId: 'o1' }))).resolves.toMatchObject({ ok: true, result: { peer: 'mac2', op: 'claim' } })
    expect(h.peerCalls.map((call) => call.label)).toEqual(['machines', 'sync', 'quorum'])
    expect(h.peerCalls[0].request).toEqual({ machineId: 'mac1' })
    expect(h.peerCalls[1].request).toEqual({ cursor: 0 })
    expect(h.peerCalls[2].request).toEqual({ occurrenceId: 'o1' })

    await expect(h.transport.deliver('mac2', envelope('i4', 'machine.status', {}, desktopProxy()))).resolves.toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    replyError(await h.transport.deliver('mac2', envelope('i5', 'bogus.op', {})), 'unknown_op')
    replyError(await h.transport.deliver('mac2', envelope('i6', 'session.read', { op: 'session.read', sessionKey: 's' })), 'invalid_authority')
    replyError(await h.transport.deliver('mac2', envelope('i7', 'session.read', { op: 'session.send', sessionKey: 's' }, desktopProxy())), 'invalid_request')
    replyError(await h.transport.deliver('mac2', envelope('i8', 'session.read', { op: 'session.read', sessionKey: 's' }, { ...desktopProxy(), hops: 2 })), 'loop_detected')
    replyError(await h.transport.deliver('mac2', { ...envelope('i9', 'machine.status', {}), extra: true }), 'invalid_request')
    expect(h.peerCalls).toHaveLength(3)
  })

  it('requires a paired fleetPeer for every inbound request', async () => {
    const net = network()
    const h = makeRouter('mac1', net)
    replyError(await h.transport.deliver('intruder', envelope('p1', 'machine.status', {})), 'peer_unauthorized')
    replyError(await h.transport.deliver('intruder', envelope('p2', 'session.read', { op: 'session.read', sessionKey: 's' }, desktopProxy())), 'peer_unauthorized')
    h.transport.peerList = [{ id: 'mac2', label: 'mac2', online: false }]
    replyError(await h.transport.deliver('mac2', envelope('p3', 'machine.status', {})), 'peer_unauthorized')
    const trusted = makeRouter('mac3', net, { trustPeer: (peerId) => (peerId === 'mac2' ? { id: 'mac2', label: 'paired' } : null) })
    await expect(trusted.transport.deliver('mac2', envelope('p4', 'machine.status', {}))).resolves.toMatchObject({ ok: true })
    expect(h.peerCalls).toHaveLength(0)
    expect(h.calls).toHaveLength(0)
  })

  it('gates cross-machine schedule execution, status and stop on synced plan and execution right', async () => {
    const net = network()
    let plan: FleetSyncedPlan | null = null
    let right: FleetExecutionRight | null = null
    const h = makeRouter('mac2', net, {
      plan: async () => plan,
      right: async () => right
    })
    const run = envelope('s1', 'schedule.run', { op: 'schedule.run', scheduleId: 'sch-1', clientRequestId: 'cr-1' }, desktopProxy('mac1'))
    replyError(await h.transport.deliver('mac1', run), 'plan_missing')
    plan = planFor('sch-1')
    replyError(await h.transport.deliver('mac1', run), 'execution_right_missing')
    right = rightFor('sch-1')
    right = { ...right, peerId: 'mac3' }
    replyError(await h.transport.deliver('mac1', run), 'execution_right_missing')
    right = { ...rightFor('sch-1'), expiresAt: 5 }
    replyError(await h.transport.deliver('mac1', run), 'execution_right_expired')
    plan = planFor('sch-1', { schedule: { ...scheduleRecord('sch-1'), state: 'paused' }, state: 'paused' })
    right = rightFor('sch-1')
    replyError(await h.transport.deliver('mac1', run), 'schedule_inactive')
    expect(h.calls).toHaveLength(0)

    plan = planFor('sch-1')
    await expect(h.transport.deliver('mac1', run)).resolves.toMatchObject({ ok: true, result: { handled: 'scheduler' } })
    expect(h.calls.at(-1)?.context).toMatchObject({ source: 'peer', peerId: 'mac1', proxy: { peerId: 'mac1', surface: 'desktop' } })

    const history = envelope('s2', 'schedule.history', { op: 'schedule.history', scheduleId: 'sch-1', limit: 5 }, desktopProxy('mac1'))
    await expect(h.transport.deliver('mac1', history)).resolves.toMatchObject({ ok: true })
    const get = envelope('s3', 'schedule.get', { op: 'schedule.get', scheduleId: 'sch-1' }, desktopProxy('mac1'))
    await expect(h.transport.deliver('mac1', get)).resolves.toMatchObject({ ok: true })

    const stop = (runId: string) => envelope(`stop-${runId}`, 'schedule.stop', { op: 'schedule.stop', scheduleId: 'sch-1', runId, clientRequestId: 'cr-2' }, desktopProxy('mac1'))
    right = rightFor('sch-1', 'mac2', { runId: 'other-run' })
    replyError(await h.transport.deliver('mac1', stop('wanted-run')), 'execution_right_missing')
    right = rightFor('sch-1', 'mac2', { runId: 'wanted-run' })
    await expect(h.transport.deliver('mac1', stop('wanted-run'))).resolves.toMatchObject({ ok: true })
    expect(h.calls).toHaveLength(4)
  })

  it('refuses remote schedule creation and filters remote schedule status by the forwarded MCP workspace', async () => {
    const net = network()
    const h = makeRouter('mac2', net, { plan: async () => planFor('sch-1', { schedule: scheduleRecord('sch-1', '/repo/other') }), right: async () => rightFor('sch-1') })
    const createDraft = {
      draft: {
        name: 'n',
        prompt: 'p',
        trigger: { kind: 'once', at: 1 },
        workspace: { kind: 'machine_paths', paths: { mac2: '/repo/other' } },
        placement: { mode: 'auto' },
        models: { preferred: { provider: 'pi', model: 'm' }, fallbacks: [] },
        notification: { policy: 'never', channels: [] },
        overlap: 'skip',
        dependsOn: []
      }
    }
    replyError(await h.transport.deliver('mac1', envelope('c1', 'schedule.create', { op: 'schedule.create', clientRequestId: 'x', ...createDraft }, desktopProxy('mac1'))), 'forbidden')
    replyError(await h.transport.deliver('mac1', envelope('c2', 'schedule.update', { op: 'schedule.update', scheduleId: 'sch-1', revision: 1, patch: { name: 'x' }, clientRequestId: 'x' }, desktopProxy('mac1'))), 'forbidden')
    replyError(await h.transport.deliver('mac1', envelope('c3', 'schedule.delete', { op: 'schedule.delete', scheduleId: 'sch-1', revision: 1, clientRequestId: 'x' }, desktopProxy('mac1'))), 'forbidden')
    replyError(await h.transport.deliver('mac1', envelope('c4', 'schedule.get', { op: 'schedule.get', scheduleId: 'sch-1' }, mcpProxy())), 'workspace_not_allowed')
    await expect(h.transport.deliver('mac1', envelope('c5', 'schedule.list', { op: 'schedule.list', limit: 5 }, desktopProxy('mac1')))).resolves.toMatchObject({ ok: true })
    await expect(h.transport.deliver('mac1', envelope('c6', 'notification.list', { op: 'notification.list', limit: 5 }, desktopProxy('mac1')))).resolves.toMatchObject({ ok: true })
    expect(h.calls.map((call) => call.request.op)).toEqual(['schedule.list', 'notification.list'])
  })

  it('denies a forwarded MCP caller without schedule capability before touching plan or claim state', async () => {
    const net = network()
    const h = makeRouter('mac2', net, { plan: async () => planFor('sch-1'), right: async () => rightFor('sch-1') })
    const proxy = mcpProxy({ caps: ['session.read'] })
    replyError(await h.transport.deliver('mac1', envelope('g1', 'schedule.run', { op: 'schedule.run', scheduleId: 'sch-1', clientRequestId: 'cr-1' }, proxy)), 'capability_denied')
    expect(h.rightInputs).toHaveLength(0)
    expect(h.calls).toHaveLength(0)
  })

  it('serves ordinary remote sessions under pairing and originator ceiling, including MCP workspace and hop bounds', async () => {
    const net = network()
    const h = makeRouter('mac2', net, {
      lookupSession: async (key) => ({ machineId: 'mac2', cwd: key === 'mine' ? '/repo/mine' : '/repo/other' })
    })
    const read = (key: string, proxy: unknown) => envelope(`r-${key}`, 'session.read', { op: 'session.read', sessionKey: key, limit: 5 }, proxy)
    await expect(h.transport.deliver('mac1', read('sess-a', desktopProxy('mac1')))).resolves.toMatchObject({ ok: true, result: { handled: 'executor', source: 'peer' } })
    expect(h.calls.at(-1)?.context.proxy).toMatchObject({ peerId: 'mac1', surface: 'desktop', hop: 1 })
    await expect(h.transport.deliver('mac1', read('mine', mcpProxy()))).resolves.toMatchObject({ ok: true })
    expect(h.calls.at(-1)?.context.authority.agent).toMatchObject({ hop: 1 })
    replyError(await h.transport.deliver('mac1', read('other', mcpProxy())), 'workspace_not_allowed')
    replyError(await h.transport.deliver('mac1', read('mine', mcpProxy({}, { hop: 3 }))), 'hop_limit_exceeded')
    const moved = envelope('m1', 'session.read', { op: 'session.read', sessionKey: 'mine', machineId: 'mac3', limit: 5 }, desktopProxy('mac1'))
    replyError(await h.transport.deliver('mac1', moved), 'not_local')
    const chained = envelope('m2', 'session.read', { op: 'session.read', sessionKey: 'mine', machineId: 'mac1', limit: 5 }, desktopProxy('mac1'))
    replyError(await h.transport.deliver('mac1', chained), 'not_local')
    expect(h.calls).toHaveLength(2)
    expect(h.transport.calls).toHaveLength(0)
  })
})

describe('fleet router callPeer and failure semantics', () => {
  it('sends internal and proxied module RPC and rejects invalid call shapes', async () => {
    const net = network()
    const mac1 = makeRouter('mac1', net)
    const mac2 = makeRouter('mac2', net)
    await expect(mac1.router.callPeer('mac2', { op: 'machine.status', payload: { machineId: 'mac1' } })).resolves.toEqual({ peer: 'mac1', op: 'machines' })
    await expectFleetError(mac1.router.callPeer('mac2', { op: 'machine.status', payload: {}, authority: desktop('mac1') }), 'invalid_request')
    await expectFleetError(mac1.router.callPeer('mac2', { op: 'session.read', payload: { op: 'session.read', sessionKey: 's', limit: 5 } }), 'invalid_authority')
    await expectFleetError(mac1.router.callPeer('mac2', { op: 'session.read', payload: { op: 'session.send', sessionKey: 's', message: 'm', clientRequestId: 'c' }, authority: desktop('mac1') }), 'invalid_request')
    await expectFleetError(mac1.router.callPeer('mac2', { op: 'bogus.op', payload: {} }), 'unknown_op')
    await expect(mac1.router.callPeer('mac2', { op: 'session.read', payload: { op: 'session.read', sessionKey: 's', limit: 5 }, authority: desktop('mac1') })).resolves.toMatchObject({ handled: 'executor', source: 'peer' })
    expect(mac2.calls).toHaveLength(1)
    mac1.transport.peerList = [{ id: 'mac2', label: 'mac2', online: false }]
    await expectFleetError(mac1.router.callPeer('mac2', { op: 'machine.status', payload: {} }), 'machine_unavailable')
  })

  it('lets the scheduler call a remote schedule guarded by plan and execution right, with unknown outcome preserved', async () => {
    const net = network()
    const mac1 = makeRouter('mac1', net)
    const mac2 = makeRouter('mac2', net, { plan: async (id) => planFor(id), right: async (input) => rightFor(input.scheduleId, 'mac2') })
    const request = { op: 'schedule.run' as const, scheduleId: 'sch-1', clientRequestId: 'cr-1' }
    await expect(mac1.router.callPeer('mac2', { op: 'schedule.run', payload: request, authority: desktop('mac1') })).resolves.toMatchObject({ handled: 'scheduler' })
    expect(mac2.calls.at(-1)?.context.proxy).toMatchObject({ peerId: 'mac1', surface: 'desktop', hop: 1 })
    mac1.transport.failNext = 'throw'
    const lost = await expectFleetError(mac1.router.callPeer('mac2', { op: 'schedule.run', payload: request, authority: desktop('mac1'), unknownOnFailure: true, idempotencyKey: 'cr-1' }), 'outcome_unknown')
    expect(lost.outcomeUnknown).toBe(true)
  })

  it('reports unknown outcome for lost writes and never silently retries them', async () => {
    const net = network()
    const mac1 = makeRouter('mac1', net)
    const mac2 = makeRouter('mac2', net)
    const port = mac1.router.portFor(sourceOf(desktop()))
    mac1.transport.failNext = 'throw'
    const create = { op: 'session.create' as const, clientRequestId: 'c1', machineId: 'mac2', workspace: { kind: 'path' as const, path: '/repo/mine' }, model: { provider: 'pi' as const, model: 'm' }, prompt: 'hello' }
    const first = await expectFleetError(port.request(create), 'outcome_unknown')
    expect(first.outcomeUnknown).toBe(true)
    expect(isFleetOutcomeUnknown(first)).toBe(true)
    expect(mac1.transport.calls).toHaveLength(1)
    expect(mac2.calls).toHaveLength(0)
    await expect(port.request(create)).resolves.toMatchObject({ handled: 'executor', source: 'peer' })
    expect(mac1.transport.calls).toHaveLength(2)
    expect(mac2.calls).toHaveLength(1)
    expect(mac2.calls[0].request).toMatchObject({ op: 'session.create', clientRequestId: 'c1' })

    mac1.transport.failNext = 'throw'
    const readError = await expectFleetError(port.request({ op: 'session.read', sessionKey: 's', machineId: 'mac2', limit: 5 }), 'transport_failed')
    expect(readError.outcomeUnknown).toBe(false)
    mac1.transport.failNext = 'garbage'
    await expectFleetError(port.request({ op: 'session.interrupt', sessionKey: 's', machineId: 'mac2' }), 'outcome_unknown')
    mac1.transport.failNext = 'garbage'
    const readGarbage = await expectFleetError(port.request({ op: 'session.read', sessionKey: 's', machineId: 'mac2', limit: 5 }), 'invalid_reply')
    expect(readGarbage.outcomeUnknown).toBe(false)
  })

  it('coalesces callPeer writes per proxy caller identity', async () => {
    const net = network()
    const mac1 = makeRouter('mac1', net)
    const mac2 = makeRouter('mac2', net, {
      lookupSession: async () => ({ machineId: 'mac2', cwd: '/repo/mine/sub', workspaceKey: WORKSPACE.key })
    })
    mac1.transport.delayMs = 25
    const payload = { op: 'session.read' as const, sessionKey: 's', limit: 5 }
    const call = (authority: FleetCallerAuthority) =>
      mac1.router.callPeer('mac2', { op: 'session.read', payload, authority, idempotencyKey: 'same' })

    const [desktopA, desktopB] = await Promise.all([call(desktop('mac1')), call(desktop('mac1'))])
    expect(desktopA).toEqual(desktopB)
    expect(mac1.transport.calls).toHaveLength(1)
    expect(mac2.calls).toHaveLength(1)

    mac1.transport.calls.length = 0
    mac2.calls.length = 0
    const [desktopReply, iphoneReply] = await Promise.all([call(desktop('mac1')), call(iphone('mac1'))])
    expect(desktopReply).toEqual(iphoneReply)
    expect(mac1.transport.calls).toHaveLength(2)
    expect(mac2.calls).toHaveLength(2)
    const surfaces = mac1.transport.calls
      .map((entry) => (entry.request as { proxy?: { surface?: string } }).proxy?.surface)
      .sort()
    expect(surfaces).toEqual(['desktop', 'iphone'])

    mac1.transport.calls.length = 0
    mac2.calls.length = 0
    const callerA = { ...CALLER, sessionKey: 'sess-a', runId: 'run-a' }
    const callerB = { ...CALLER, sessionKey: 'sess-b', runId: 'run-b' }
    await Promise.all([
      call(mcp('mac1', undefined, callerA)),
      call(mcp('mac1', undefined, callerB))
    ])
    expect(mac1.transport.calls).toHaveLength(2)
    expect(mac2.calls).toHaveLength(2)
  })

  it('coalesces concurrent identical idempotent writes', async () => {
    const net = network()
    const mac1 = makeRouter('mac1', net)
    const mac2 = makeRouter('mac2', net)
    mac1.transport.delayMs = 25
    const port = mac1.router.portFor(sourceOf(desktop()))
    const send = { op: 'session.send' as const, sessionKey: 's', machineId: 'mac2', message: 'hi', clientRequestId: 'same' }
    const [a, b] = await Promise.all([port.request(send), port.request(send)])
    expect(a).toEqual(b)
    expect(mac1.transport.calls).toHaveLength(1)
    expect(mac2.calls).toHaveLength(1)
    await port.request({ ...send, clientRequestId: 'other' })
    expect(mac1.transport.calls).toHaveLength(2)
    expect(mac2.calls).toHaveLength(2)
  })

  it.each(['mac1', 'mac2'])('shares only the same in-flight session intent and authority on %s', async (machineId) => {
    const net = network()
    const executorResult = async () => {
      await new Promise<void>((resolve) => setImmediate(resolve))
      return { session: { sessionKey: 'created' } }
    }
    const source = makeRouter('mac1', net, { executorResult })
    const remote = makeRouter('mac2', net, { executorResult })
    const authority: FleetCallerAuthority = { ...mcp(), callerProvider: 'opencode', permissionMode: 'default' }
    const request = {
      op: 'session.create' as const, machineId, clientRequestId: 'same-id', prompt: 'private-task',
      model: { provider: 'claude' as const, model: 'm' },
      workspace: { kind: 'path' as const, path: WORKSPACE.cwd }
    }
    const send = (proof = authority, intent = request) => source.router.portFor(sourceOf(proof)).request(intent)
    const changes: FleetCallerAuthority[] = [
      { ...authority, permissionMode: 'full_access' },
      { ...authority, callerProvider: 'qoder' },
      { ...authority, agent: { ...CALLER, grantId: 'private-grant' } },
      { ...authority, agent: { ...CALLER, providerSessionKey: 'other-native' } },
      { ...authority, workspace: { ...WORKSPACE, key: 'another-workspace' } },
      { ...authority, caps: new Set(['session.write']) }
    ]
    const [first, same, ...conflicts] = await Promise.all([
      send(),
      send({ ...authority, caps: new Set([...authority.caps].reverse()) }),
      expectFleetError(send(authority, { ...request, prompt: 'other-task' }), 'idempotency_conflict'),
      ...changes.map((proof) => expectFleetError(send(proof), 'idempotency_conflict'))
    ] as const)
    expect(first).toEqual({ session: { sessionKey: 'created' } })
    expect(same).toEqual(first)
    for (const error of conflicts) expect(error.message).not.toMatch(/private-task|other-task|private-grant|other-native/)
    expect(source.calls.length + remote.calls.length).toBe(1)
    expect(source.transport.calls).toHaveLength(machineId === 'mac1' ? 0 : 1)
  })

  it('rejects a concurrent target change on one machine across the port and peer RPC', async () => {
    const net = network()
    const source = makeRouter('mac1', net)
    const target = makeRouter('mac2', net)
    source.transport.delayMs = 25
    const authority = desktop()
    const port = source.router.portFor(sourceOf(authority))
    const send = { op: 'session.send' as const, machineId: 'mac2', clientRequestId: 'same', sessionKey: 'first', message: 'text' }
    const pending = source.router.callPeer('mac2', { op: send.op, payload: send, authority, idempotencyKey: 'same', unknownOnFailure: true })
    const [first, same] = await Promise.all([
      pending, port.request(send),
      expectFleetError(port.request({ ...send, sessionKey: 'second' }), 'idempotency_conflict'),
      expectFleetError(source.router.callPeer('mac2', {
        op: send.op, payload: { ...send, message: 'changed' }, authority, idempotencyKey: 'same', unknownOnFailure: true
      }), 'idempotency_conflict')
    ])
    expect(same).toEqual(first)
    expect(source.transport.calls).toHaveLength(1)
    expect(target.calls).toHaveLength(1)
    expect(target.calls[0].request).toMatchObject({ sessionKey: 'first', message: 'text' })
  })

  it('keeps the same id independent across target machines and distinct caller identities', async () => {
    const net = network()
    const source = makeRouter('mac1', net)
    const remote = makeRouter('mac2', net)
    const request = {
      op: 'session.create' as const, clientRequestId: 'same', prompt: 'text',
      workspace: { kind: 'path' as const, path: WORKSPACE.cwd }, model: { provider: 'claude' as const, model: 'm' }
    }
    const send = (machineId: string, sessionKey: string, runId: string) =>
      source.router.portFor(sourceOf({
        ...mcp('mac1', undefined, { ...CALLER, sessionKey, runId }), callerProvider: 'claude', permissionMode: 'default'
      })).request({ ...request, machineId })
    await Promise.all([send('mac1', 'a:b', 'c'), send('mac2', 'a:b', 'c'), send('mac2', 'a', 'b:c')])
    expect(source.calls).toHaveLength(1)
    expect(remote.calls).toHaveLength(2)
  })

  it('forwards the internal RPC snapshot whose fingerprint reserved the request', async () => {
    const net = network()
    const source = makeRouter('mac1', net)
    const target = makeRouter('mac2', net)
    const payload = { occurrenceId: 'slot', term: 1 }
    const claim = () => source.router.callPeer('mac2', { op: 'claim.acquire', payload, idempotencyKey: 'vote' })
    const pending = claim()
    payload.term = 2
    await Promise.all([pending, expectFleetError(claim(), 'idempotency_conflict')])
    expect(target.peerCalls.map((call) => call.request)).toEqual([{ occurrenceId: 'slot', term: 1 }])
  })

  it('shares transport loss for identical calls and clears their reservation after failure', async () => {
    const net = network()
    const source = makeRouter('mac1', net)
    const target = makeRouter('mac2', net)
    source.transport.failNext = 'throw'
    const port = source.router.portFor(sourceOf(desktop()))
    const send = { op: 'session.send' as const, machineId: 'mac2', sessionKey: 'first', clientRequestId: 'lost', message: 'text' }
    const errors = await Promise.all([
      expectFleetError(port.request(send), 'outcome_unknown'), expectFleetError(port.request(send), 'outcome_unknown')
    ])
    expect(errors.every(isFleetOutcomeUnknown)).toBe(true)
    expect(source.transport.calls).toHaveLength(1)
    expect(target.calls).toHaveLength(0)
    await expect(port.request(send)).resolves.toMatchObject({ handled: 'executor' })
    expect(source.transport.calls).toHaveLength(2)
    expect(target.calls).toHaveLength(1)
  })

  it('maps module errors and closes the transport', async () => {
    const net = network()
    const h = makeRouter('mac1', net, { executorThrows: { code: 'session_not_found', message: 'missing session' } })
    const port = h.router.portFor(sourceOf(desktop()))
    const failure = await expectFleetError(port.request({ op: 'session.read', sessionKey: 's', limit: 5 }), 'session_not_found')
    expect(failure.outcomeUnknown).toBe(false)
    h.router.close()
    expect(h.transport.closed).toBe(true)
  })
})
