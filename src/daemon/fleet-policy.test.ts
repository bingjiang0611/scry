import { describe, expect, it } from 'vitest'
import {
  authorizeFleetRequest,
  createDesktopAuthority,
  createForwardedAuthority,
  createIphoneAuthority,
  createMcpAuthority,
  createScheduleAuthority,
  filterFleetResultForAuthority,
  fleetNotificationTargetVisible,
  forwardedCallerFromAuthority,
  validFleetAuthority,
  workspaceRefAllowed,
  type FleetNotificationTarget,
  type FleetResultFilterContext,
  type FleetSessionTarget
} from './fleet-policy'
import type { FleetRequest, Schedule } from '../shared/fleet'

const CALLER = { sessionKey: 'sess-1', providerSessionKey: 'prov-1', runId: 'run-1', hop: 0, grantId: 'grant-1' }
const WORKSPACE = { key: 'git:/repo/mine', cwd: '/repo/mine', repository: 'origin/mine' }
const PAIRED = new Set(['mac1', 'mac2'])

function mcp(caps?: Parameters<typeof createMcpAuthority>[0]['caps']) {
  const authority = createMcpAuthority({ caller: CALLER, workspace: WORKSPACE, machineId: 'mac1', caps })
  if (!authority) throw new Error('mcp authority expected')
  return authority
}

function authorize(authority: ReturnType<typeof createDesktopAuthority>, request: FleetRequest, extra: Record<string, unknown> = {}) {
  return authorizeFleetRequest(authority, request, { pairedMachines: PAIRED, ...extra })
}

describe('fleet policy authorities', () => {
  it('builds desktop and iphone user origins and refuses revoked or expired devices', () => {
    const desktop = createDesktopAuthority({ machineId: 'mac1' })
    expect(validFleetAuthority(desktop)).toBe(true)
    expect(desktop.origin).toEqual({ kind: 'user', surface: 'desktop', machineId: 'mac1' })
    expect(desktop.caps.has('schedule.write')).toBe(true)

    const iphone = createIphoneAuthority({ deviceId: 'device-1', paired: true, machineId: 'mac1' })
    expect(iphone?.origin).toEqual({ kind: 'user', surface: 'iphone', machineId: 'mac1' })
    expect(iphone?.deviceId).toBe('device-1')
    expect(createIphoneAuthority({ deviceId: 'device-1', paired: false })).toBeNull()
    expect(createIphoneAuthority({ deviceId: 'device-1', paired: true, revoked: true })).toBeNull()
    expect(createIphoneAuthority({ deviceId: 'device-1', paired: true, expiresAt: 100, now: 100 })).toBeNull()
    expect(createIphoneAuthority({ deviceId: 'device-1', paired: true, expiresAt: 101, now: 100 })).not.toBeNull()
    expect(iphone?.caps.has('session.read')).toBe(true)
    expect(iphone?.caps.has('session.write')).toBe(false)
    expect(createIphoneAuthority({ deviceId: 'device-1', paired: true, caps: ['session.write'] })).toBeNull()
  })

  it('gives MCP callers full business caps bounded by the active agent identity and workspace', () => {
    const authority = mcp()
    expect(validFleetAuthority(authority)).toBe(true)
    expect(authority.origin).toEqual({ kind: 'agent', sessionKey: 'sess-1' })
    expect([...authority.caps].sort()).toEqual(
      ['machine.read', 'notification.read', 'notification.write', 'schedule.read', 'schedule.run', 'schedule.write', 'session.read', 'session.write']
    )
    expect(createMcpAuthority({ caller: { ...CALLER, sessionKey: '' }, workspace: WORKSPACE })).toBeNull()
    expect(createMcpAuthority({ caller: { ...CALLER, hop: 4 }, workspace: WORKSPACE })).toBeNull()
    expect(createMcpAuthority({ caller: CALLER, workspace: { key: '', cwd: '/repo/mine' } })).toBeNull()
    expect(createMcpAuthority({ caller: CALLER, workspace: WORKSPACE, caps: ['not-a-cap' as never] })).toBeNull()
  })

  it('expresses a schedule-run origin ceiling for cross-machine execution', () => {
    const authority = createScheduleAuthority({ scheduleId: 'sch-1', runId: 'run-9', machineId: 'mac1' })
    expect(authority?.origin).toEqual({ kind: 'schedule', scheduleId: 'sch-1', runId: 'run-9' })
    expect(authority && validFleetAuthority(authority)).toBe(true)
    const claim = forwardedCallerFromAuthority(authority!)
    const rebuilt = createForwardedAuthority(claim, { machineId: 'mac2' })
    expect(rebuilt).toMatchObject({ ok: true, authority: { origin: { kind: 'schedule', scheduleId: 'sch-1', runId: 'run-9' } } })
    expect(createScheduleAuthority({ scheduleId: '', runId: 'run-9' })).toBeNull()
  })

  it('applies a tier ceiling and rejects malformed authority objects', () => {
    const narrow = mcp(['session.read', 'schedule.read'])
    expect(authorize(narrow, { op: 'schedule.list' }).ok).toBe(true)
    expect(authorize(narrow, { op: 'schedule.create', clientRequestId: 'c1', draft: {} as never })).toMatchObject({ ok: false, code: 'capability_denied' })
    expect(authorize(narrow, { op: 'machine.list' })).toMatchObject({ ok: false, code: 'capability_denied' })
    expect(validFleetAuthority({ ...narrow, origin: { kind: 'user', surface: 'desktop' } })).toBe(false)
    expect(validFleetAuthority({ ...createDesktopAuthority(), caps: new Set(['bogus']) as never })).toBe(false)
  })
})

describe('fleet policy request authorization', () => {
  it('lets MCP callers manage every business op inside their workspace', () => {
    const authority = { ...mcp(), callerProvider: 'rotom' as const, permissionMode: 'full_access' as const }
    const results = [
      authorize(authority, { op: 'machine.list' }),
      authorize(authority, { op: 'machine.select', placement: { mode: 'prefer', machineIds: ['mac2'] }, workspace: { kind: 'machine_paths', paths: { mac2: '/repo/mine' } } }),
      authorize(authority, { op: 'session.create', clientRequestId: 'c1', machineId: 'mac1', workspace: { kind: 'path', path: '/repo/mine/sub' }, model: { provider: 'pi', model: 'm' }, prompt: 'hello' }),
      authorize(authority, { op: 'schedule.create', clientRequestId: 'c2', draft: { name: 'n', prompt: 'p', trigger: { kind: 'once', at: 1 }, workspace: { kind: 'git_repo', repository: 'origin/mine' }, placement: { mode: 'auto' }, models: { preferred: { provider: 'pi', model: 'm' }, fallbacks: [] }, notification: { policy: 'never', channels: [] }, overlap: 'skip', dependsOn: [] } }),
      authorize(authority, { op: 'schedule.run', scheduleId: 'sch-1', clientRequestId: 'c3' }, { schedule: { workspaceRefs: [{ kind: 'path', path: '/repo/mine' }] } }),
      authorize(authority, { op: 'notification.list' })
    ]
    for (const result of results) expect(result.ok).toBe(true)
  })

  it('requires known provider effects for MCP creation even under the same permission label', () => {
    const create = {
      op: 'session.create' as const, clientRequestId: 'create', machineId: 'mac1',
      workspace: { kind: 'path' as const, path: WORKSPACE.cwd },
      model: { provider: 'claude' as const, model: 'm' }, prompt: 'hello'
    }
    expect(authorize(mcp(), create)).toMatchObject({ ok: false, code: 'cross_provider_permission_unsupported' })
    expect(authorize({ ...mcp(), callerProvider: 'codex', permissionMode: 'default' }, create))
      .toMatchObject({ ok: false, code: 'permission_wider_than_caller' })
    expect(authorize({ ...mcp(), callerProvider: 'qoder', permissionMode: 'auto_review' }, create))
      .toMatchObject({ ok: false, code: 'permission_wider_than_caller' })
    expect(authorize({ ...mcp(), callerProvider: 'opencode', permissionMode: 'default' }, create).ok).toBe(true)
  })

  it('rejects cross-workspace targets, including repository and path mappings', () => {
    const authority = mcp()
    expect(authorize(authority, { op: 'session.create', clientRequestId: 'c1', machineId: 'mac1', workspace: { kind: 'path', path: '/repo/other' }, model: { provider: 'pi', model: 'm' }, prompt: 'hello' }))
      .toMatchObject({ ok: false, code: 'workspace_not_allowed' })
    expect(authorize(authority, { op: 'session.create', clientRequestId: 'c1', machineId: 'mac1', workspace: { kind: 'path', path: '/repo/mine/../other' }, model: { provider: 'pi', model: 'm' }, prompt: 'hello' }))
      .toMatchObject({ ok: false, code: 'workspace_not_allowed' })
    expect(authorize(authority, { op: 'session.create', clientRequestId: 'c1', machineId: 'mac1', workspace: { kind: 'git_repo', repository: 'origin/other' }, model: { provider: 'pi', model: 'm' }, prompt: 'hello' }))
      .toMatchObject({ ok: false, code: 'workspace_not_allowed' })
    expect(authorize(authority, { op: 'session.read', sessionKey: 'sess-other' }, { session: { machineId: 'mac1', cwd: '/repo/other' } }))
      .toMatchObject({ ok: false, code: 'workspace_not_allowed' })
    expect(authorize(authority, { op: 'session.read', sessionKey: 'sess-mine' }, { session: { machineId: 'mac1', cwd: '/repo/mine/sub' } }).ok).toBe(true)
    expect(authorize(authority, { op: 'session.read', sessionKey: 'sess-unknown' }, { session: null }).ok).toBe(true)
    expect(authorize(authority, { op: 'session.read', sessionKey: 'sess-x' })).toMatchObject({ ok: false, code: 'target_not_allowed' })
    expect(authorize(authority, { op: 'schedule.get', scheduleId: 'sch-other' }, { schedule: { workspaceRefs: [{ kind: 'path', path: '/repo/other' }] } }))
      .toMatchObject({ ok: false, code: 'workspace_not_allowed' })
    expect(authorize(authority, { op: 'schedule.get', scheduleId: 'sch-x' })).toMatchObject({ ok: false, code: 'target_not_allowed' })
    expect(authorize(authority, { op: 'schedule.create', clientRequestId: 'c2', draft: { name: 'n', prompt: 'p', trigger: { kind: 'once', at: 1 }, workspace: { kind: 'machine_paths', paths: { mac2: '/mnt/other' } }, placement: { mode: 'auto' }, models: { preferred: { provider: 'pi', model: 'm' }, fallbacks: [] }, notification: { policy: 'never', channels: [] }, overlap: 'skip', dependsOn: [] } }))
      .toMatchObject({ ok: false, code: 'workspace_not_allowed' })
  })

  it('scopes MCP session lists to the caller workspace and refuses remote listing', () => {
    const authority = { ...mcp(), callerProvider: 'claude' as const, permissionMode: 'default' as const }
    const scoped = authorize(authority, { op: 'session.list', limit: 5 })
    expect(scoped).toMatchObject({ ok: true, request: { op: 'session.list', scope: 'workspace', cwd: '/repo/mine', limit: 5 } })
    expect(authorize(authority, { op: 'session.list', cwd: '/repo/mine/sub' }).ok).toBe(true)
    expect(authorize(authority, { op: 'session.list', cwd: '/repo/other' })).toMatchObject({ ok: false, code: 'workspace_not_allowed' })
    expect(authorize(authority, { op: 'session.list', machineId: 'mac2' })).toMatchObject({ ok: true, request: { op: 'session.list', machineId: 'mac2', scope: 'workspace' } })
    expect(authorize(authority, { op: 'session.list', machineId: 'mac1' }).ok).toBe(true)
    // An explicit remote session target defers the workspace check to the target machine.
    expect(authorize(authority, { op: 'session.send', sessionKey: 'remote-sess', machineId: 'mac2', message: 'hi', clientRequestId: 'c1' }).ok).toBe(true)
    expect(authorize(authority, { op: 'session.send', sessionKey: 'remote-sess', machineId: 'mac2', message: 'hi', clientRequestId: 'c1' }, { session: { machineId: 'mac2', cwd: '/repo/other' } }))
      .toMatchObject({ ok: false, code: 'workspace_not_allowed' })
  })

  it('only targets paired fleet machines for every surface', () => {
    const mcpAuthority = mcp()
    expect(authorize(mcpAuthority, { op: 'machine.status', machineId: 'mac9' })).toMatchObject({ ok: false, code: 'machine_not_paired' })
    expect(authorize(mcpAuthority, { op: 'machine.status', machineId: 'mac2' }).ok).toBe(true)
    expect(authorize(mcpAuthority, { op: 'session.create', clientRequestId: 'c1', machineId: 'mac9', workspace: { kind: 'path', path: '/repo/mine' }, model: { provider: 'pi', model: 'm' }, prompt: 'hello' }))
      .toMatchObject({ ok: false, code: 'machine_not_paired' })
    expect(authorize(mcpAuthority, { op: 'machine.select', placement: { mode: 'fixed', machineIds: ['mac2', 'mac9'] } }))
      .toMatchObject({ ok: false, code: 'machine_not_paired' })
    expect(authorize(mcpAuthority, { op: 'schedule.create', clientRequestId: 'c2', draft: { name: 'n', prompt: 'p', trigger: { kind: 'once', at: 1 }, workspace: { kind: 'machine_paths', paths: { mac9: '/repo/mine' } }, placement: { mode: 'auto' }, models: { preferred: { provider: 'pi', model: 'm' }, fallbacks: [] }, notification: { policy: 'never', channels: [] }, overlap: 'skip', dependsOn: [] } }))
      .toMatchObject({ ok: false, code: 'machine_not_paired' })
    const iphone = createIphoneAuthority({ deviceId: 'd', paired: true, machineId: 'mac1' })!
    expect(authorize(iphone, { op: 'machine.status', machineId: 'mac9' })).toMatchObject({ ok: false, code: 'machine_not_paired' })
  })

  it('leaves desktop and iphone callers unconstrained by workspace while keeping their origin', () => {
    const desktop = createDesktopAuthority({ machineId: 'mac1' })
    expect(authorize(desktop, { op: 'session.read', sessionKey: 'other-workspace', cwd: undefined } as never, { session: { machineId: 'mac2', cwd: '/anywhere' } }).ok).toBe(true)
    const created = authorize(desktop, { op: 'schedule.create', clientRequestId: 'c', draft: { name: 'n', prompt: 'p', trigger: { kind: 'once', at: 1 }, workspace: { kind: 'machine_paths', paths: { mac2: '/srv/any' } }, placement: { mode: 'auto' }, models: { preferred: { provider: 'pi', model: 'm' }, fallbacks: [] }, notification: { policy: 'never', channels: [] }, overlap: 'skip', dependsOn: [] } })
    expect(created).toMatchObject({ ok: true, origin: { kind: 'user', surface: 'desktop', machineId: 'mac1' } })
    const iphone = createIphoneAuthority({ deviceId: 'd', paired: true, machineId: 'mac1' })!
    const origin = authorize(iphone, { op: 'machine.list' })
    expect(origin).toMatchObject({ ok: true, origin: { kind: 'user', surface: 'iphone', machineId: 'mac1' } })
  })

  it('checks workspace references lexically and refuses unverifiable repositories', () => {
    expect(workspaceRefAllowed({ kind: 'path', path: '/repo/mine' }, WORKSPACE)).toBe(true)
    expect(workspaceRefAllowed({ kind: 'path', path: '/repo/mine/a/b' }, WORKSPACE)).toBe(true)
    expect(workspaceRefAllowed({ kind: 'path', path: '/repo/mine-other' }, WORKSPACE)).toBe(false)
    expect(workspaceRefAllowed({ kind: 'path', path: 'relative' }, WORKSPACE)).toBe(false)
    expect(workspaceRefAllowed({ kind: 'repository', repository: '/repo/mine' }, WORKSPACE)).toBe(true)
    expect(workspaceRefAllowed({ kind: 'repository', repository: 'origin/other' }, WORKSPACE)).toBe(false)
    expect(workspaceRefAllowed({ kind: 'repository', repository: WORKSPACE.key }, WORKSPACE)).toBe(true)
  })
})

describe('fleet notification remote schedule session visibility', () => {
  const visibleSchedule = { workspaceRefs: [{ kind: 'path' as const, path: '/repo/mine' }] }
  const hiddenSchedule = { workspaceRefs: [{ kind: 'path' as const, path: '/repo/other' }] }
  const baseContext: FleetResultFilterContext = {
    lookupSchedule: (id) => (id === 'mine' ? visibleSchedule : id === 'other' ? hiddenSchedule : null),
    lookupSession: () => null,
    pairedMachines: PAIRED,
    localId: 'mac1'
  }
  const target: FleetNotificationTarget = { scheduleId: 'mine', runId: 'run-remote', sessionKey: 'remote-sess' }

  it('allows a notification only when the visible plan, run and paired remote machine prove the same session', async () => {
    const context: FleetResultFilterContext = {
      ...baseContext,
      lookupSession: (key) => key === 'remote-sess'
        ? { machineId: 'mac2', cwd: null, scheduleId: 'mine', runId: 'run-remote' }
        : null
    }
    await expect(fleetNotificationTargetVisible(target, WORKSPACE, context)).resolves.toBe(true)
  })

  it('rejects wrong bindings, local directories and cross-workspace remote sessions', async () => {
    const cases: Array<{
      label: string
      session: FleetSessionTarget | null
      target?: FleetNotificationTarget
      context?: Partial<FleetResultFilterContext>
    }> = [
      { label: 'different schedule binding', session: { machineId: 'mac2', cwd: null, scheduleId: 'other', runId: 'run-remote' } },
      { label: 'different run binding', session: { machineId: 'mac2', cwd: null, scheduleId: 'mine', runId: 'run-other' } },
      { label: 'unbound remote session', session: { machineId: 'mac2', cwd: null } },
      { label: 'local machine wrong directory', session: { machineId: 'mac1', cwd: '/repo/other', scheduleId: 'mine', runId: 'run-remote' } },
      { label: 'local machine unknown directory', session: { machineId: 'mac1', cwd: null, scheduleId: 'mine', runId: 'run-remote' } },
      { label: 'unpaired remote machine', session: { machineId: 'mac9', cwd: null, scheduleId: 'mine', runId: 'run-remote' } },
      { label: 'missing notification run id', session: { machineId: 'mac2', cwd: null, scheduleId: 'mine', runId: 'run-remote' }, target: { scheduleId: 'mine', runId: null, sessionKey: 'remote-sess' } },
      { label: 'schedule outside workspace', session: { machineId: 'mac2', cwd: null, scheduleId: 'other', runId: 'run-other' }, target: { scheduleId: 'other', runId: 'run-other', sessionKey: 'remote-sess' } },
      { label: 'missing paired machine context', session: { machineId: 'mac2', cwd: null, scheduleId: 'mine', runId: 'run-remote' }, context: { pairedMachines: undefined } },
      { label: 'missing local machine context', session: { machineId: 'mac2', cwd: null, scheduleId: 'mine', runId: 'run-remote' }, context: { localId: undefined } }
    ]
    for (const entry of cases) {
      const context: FleetResultFilterContext = {
        ...baseContext,
        ...entry.context,
        lookupSession: () => entry.session
      }
      await expect(fleetNotificationTargetVisible(entry.target ?? target, WORKSPACE, context), entry.label).resolves.toBe(false)
    }
  })

  it('keeps direct MCP session authorization unchanged when the remote session cwd is unknown', () => {
    const authority = mcp()
    const session: FleetSessionTarget = { machineId: 'mac2', cwd: null, scheduleId: 'mine', runId: 'run-remote' }
    expect(authorizeFleetRequest(authority, { op: 'session.read', sessionKey: 'remote-sess', limit: 5 }, {
      pairedMachines: PAIRED,
      session
    })).toMatchObject({ ok: false, code: 'workspace_not_allowed' })
    expect(authorizeFleetRequest(authority, { op: 'session.read', sessionKey: 'remote-sess', machineId: 'mac2', limit: 5 }, {
      pairedMachines: PAIRED,
      session
    })).toMatchObject({ ok: false, code: 'workspace_not_allowed' })
  })
})

describe('fleet policy forwarded caller ceiling', () => {
  it('rebuilds a bounded authority from a trusted peer annotation', () => {
    const source = mcp(['session.read', 'schedule.read'])
    const claim = forwardedCallerFromAuthority(source)
    const rebuilt = createForwardedAuthority(claim, { machineId: 'mac2' })
    expect(rebuilt.ok).toBe(true)
    if (!rebuilt.ok) return
    expect(rebuilt.authority.origin).toEqual({ kind: 'agent', sessionKey: 'sess-1' })
    expect(rebuilt.authority.workspace).toEqual(WORKSPACE)
    expect(rebuilt.authority.agent?.hop).toBe(1)
    expect([...rebuilt.authority.caps].sort()).toEqual(['schedule.read', 'session.read'])
    expect(rebuilt.authority.machineId).toBe('mac2')
  })

  it('refuses chained proxies, widened caps, missing MCP scope and mismatched origins', () => {
    const claim = forwardedCallerFromAuthority(mcp())
    expect(createForwardedAuthority({ ...claim, hops: 2 }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'hop_limit_exceeded' })
    expect(createForwardedAuthority({ ...claim, hops: 0 }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'hop_limit_exceeded' })
    expect(createForwardedAuthority({ ...claim, caps: ['root'] }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'invalid_authority' })
    expect(createForwardedAuthority({ ...claim, workspace: undefined }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'invalid_authority' })
    expect(createForwardedAuthority({ ...claim, agent: undefined }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'invalid_authority' })
    expect(createForwardedAuthority({ ...claim, origin: { kind: 'user', surface: 'desktop' } }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'invalid_authority' })
    expect(createForwardedAuthority({ ...claim, extra: true }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'invalid_authority' })
    expect(createForwardedAuthority({ ...claim, agent: { ...claim.agent, hop: 3 } }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'hop_limit_exceeded' })
    expect(createForwardedAuthority({ ...claim, agent: { ...claim.agent, hop: 2 } }, { machineId: 'mac2' })).toMatchObject({ ok: true })
    expect(createForwardedAuthority({ ...claim, permissionMode: 'root' }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'invalid_authority' })
    expect(createForwardedAuthority({ ...claim, callerProvider: 'unknown' }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'invalid_authority' })
    const desktop = forwardedCallerFromAuthority(createDesktopAuthority({ machineId: 'mac1' }))
    expect(createForwardedAuthority({ ...desktop, callerProvider: 'codex' }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'invalid_authority' })
    expect(createForwardedAuthority({ ...desktop, workspace: WORKSPACE }, { machineId: 'mac2' })).toMatchObject({ ok: false, code: 'invalid_authority' })
    expect(createForwardedAuthority(desktop, { machineId: 'mac2' }).ok).toBe(true)
  })
})

describe('fleet policy result filtering', () => {
  const mcpAuthority = mcp()
  const schedule = (id: string, path: string) => ({ id, workspace: { kind: 'machine_paths', paths: { mac1: path } } }) as unknown as Schedule
  const notificationLookups: FleetResultFilterContext = {
    lookupSchedule: (id) => ({ workspaceRefs: [{ kind: 'path', path: id === 'mine' ? '/repo/mine' : '/repo/other' }] }),
    lookupSession: (key) => ({ machineId: 'mac1', cwd: key === 'sess-mine' ? '/repo/mine' : '/repo/other' })
  }

  it('refuses MCP list pages that still contain rows outside the caller workspace', async () => {
    await expect(filterFleetResultForAuthority(
      mcpAuthority,
      { op: 'session.list', limit: 20 },
      { sessions: [{ sessionKey: 'a', cwd: '/repo/mine/sub' }, { sessionKey: 'b', cwd: '/repo/other' }, { sessionKey: 'c', cwd: null }], nextCursor: 'host-cursor', total: 3 },
      {}
    )).rejects.toMatchObject({ code: 'workspace_not_allowed' })

    await expect(filterFleetResultForAuthority(
      mcpAuthority,
      { op: 'schedule.list', limit: 20 },
      { schedules: [schedule('mine', '/repo/mine'), schedule('other', '/repo/other')], nextCursor: 'host-cursor', total: 2 },
      {}
    )).rejects.toMatchObject({ code: 'workspace_not_allowed' })

    await expect(filterFleetResultForAuthority(
      mcpAuthority,
      { op: 'notification.list', limit: 20 },
      {
        notifications: [
          { id: 'n1', scheduleId: 'mine', sessionKey: null, readAt: null },
          { id: 'n2', scheduleId: 'other', sessionKey: null, readAt: null },
          { id: 'n3', scheduleId: null, sessionKey: 'sess-mine', readAt: 5 },
          { id: 'n4', scheduleId: null, sessionKey: null, readAt: null }
        ],
        nextCursor: 'host-cursor',
        total: 4,
        unread: 3
      },
      notificationLookups
    )).rejects.toMatchObject({ code: 'workspace_not_allowed' })
  })

  it('passes a fully scoped MCP page through without rewriting counts or pagination', async () => {
    const sessions = await filterFleetResultForAuthority(
      mcpAuthority,
      { op: 'session.list', limit: 20 },
      { sessions: [{ sessionKey: 'a', cwd: '/repo/mine' }], nextCursor: 'sess-cursor', total: 25 },
      {}
    ) as { sessions: unknown[]; nextCursor: string | null; total: number }
    expect(sessions.sessions).toHaveLength(1)
    expect(sessions.total).toBe(25)
    expect(sessions.nextCursor).toBe('sess-cursor')

    const schedules = await filterFleetResultForAuthority(
      mcpAuthority,
      { op: 'schedule.list', limit: 20 },
      { schedules: [schedule('mine', '/repo/mine')], nextCursor: 'sched-cursor', total: 7 },
      {}
    ) as { schedules: unknown[]; nextCursor: string | null; total: number }
    expect(schedules.schedules).toHaveLength(1)
    expect(schedules.total).toBe(7)
    expect(schedules.nextCursor).toBe('sched-cursor')

    const notifications = await filterFleetResultForAuthority(
      mcpAuthority,
      { op: 'notification.list', limit: 20 },
      {
        notifications: [
          { id: 'n1', scheduleId: 'mine', sessionKey: null, readAt: null },
          { id: 'n3', scheduleId: null, sessionKey: 'sess-mine', readAt: 5 }
        ],
        nextCursor: 'note-cursor',
        total: 9,
        unread: 4
      },
      notificationLookups
    ) as { notifications: unknown[]; nextCursor: string | null; total: number; unread: number }
    expect(notifications.notifications).toHaveLength(2)
    expect(notifications.total).toBe(9)
    expect(notifications.unread).toBe(4)
    expect(notifications.nextCursor).toBe('note-cursor')
  })

  it('validates remote session pages against the target machine and mapped path', async () => {
    const valid = {
      sessions: [{ sessionKey: 'remote-1', cwd: '/remote/repo/sub', machineId: 'mac2' }],
      nextCursor: 'remote-cursor',
      total: 1
    }
    await expect(filterFleetResultForAuthority(
      mcpAuthority,
      { op: 'session.list', machineId: 'mac2', limit: 20 },
      valid,
      {}
    )).resolves.toEqual(valid)
    await expect(filterFleetResultForAuthority(
      mcpAuthority,
      { op: 'session.list', machineId: 'mac2', limit: 20 },
      {
        ...valid,
        sessions: [{ ...valid.sessions[0], title: 'remote', pendingQuestions: 1, extra: 'drop-me' }]
      },
      {}
    )).resolves.toEqual({
      ...valid,
      sessions: [{ ...valid.sessions[0], title: 'remote', pendingQuestions: 1 }]
    })
    for (const invalid of [
      { ...valid, sessions: [{ ...valid.sessions[0], machineId: 'mac1' }] },
      { ...valid, sessions: [{ ...valid.sessions[0], cwd: 'relative/repo' }] },
      { ...valid, sessions: [{ ...valid.sessions[0], cwd: '/remote/repo/../other' }] }
    ]) {
      await expect(filterFleetResultForAuthority(
        mcpAuthority,
        { op: 'session.list', machineId: 'mac2', limit: 20 },
        invalid,
        {}
      )).rejects.toMatchObject({ code: 'workspace_not_allowed' })
    }
    for (const malformed of [
      { ...valid, total: 0 },
      { sessions: 'raw-remote-secret', nextCursor: null, total: 1 }
    ]) {
      await expect(filterFleetResultForAuthority(
        mcpAuthority,
        { op: 'session.list', machineId: 'mac2', limit: 20 },
        malformed,
        {}
      )).rejects.toMatchObject({ code: 'handler_failed' })
    }
  })

  it('refuses an MCP notification page even when every row on it is hidden', async () => {
    await expect(filterFleetResultForAuthority(
      mcpAuthority,
      { op: 'notification.list', limit: 20 },
      {
        notifications: [{ id: 'n2', scheduleId: 'other', sessionKey: null, readAt: null }],
        nextCursor: 'host-cursor',
        total: 9,
        unread: 4
      },
      notificationLookups
    )).rejects.toMatchObject({ code: 'workspace_not_allowed' })
  })

  it('keeps notification.read payloads free of list-only counters', async () => {
    const filtered = await filterFleetResultForAuthority(
      mcpAuthority,
      { op: 'notification.read', ids: ['n1', 'n2'] },
      {
        notifications: [
          { id: 'n1', scheduleId: 'mine', sessionKey: null, readAt: null },
          { id: 'n2', scheduleId: 'other', sessionKey: null, readAt: null }
        ]
      },
      notificationLookups
    )
    expect(filtered).toEqual({ notifications: [{ id: 'n1', scheduleId: 'mine', sessionKey: null, readAt: null }] })
  })

  it('fails closed on malformed MCP list pages instead of returning raw payloads', async () => {
    const cases: Array<{ request: FleetRequest; result: unknown }> = [
      { request: { op: 'session.list', limit: 20 }, result: 'raw-session-secret' },
      { request: { op: 'session.list', limit: 20 }, result: { sessions: { secret: 'other' } } },
      { request: { op: 'schedule.list', limit: 20 }, result: { schedules: 'raw-schedule-secret' } },
      { request: { op: 'notification.list', limit: 20 }, result: 'raw-notification-secret' },
      { request: { op: 'notification.list', limit: 20 }, result: { notifications: { secret: 'other' } } },
      { request: { op: 'notification.read', ids: ['n1'] }, result: { notifications: 'raw-read-secret' } }
    ]
    for (const { request, result } of cases) {
      await expect(filterFleetResultForAuthority(mcpAuthority, request, result, notificationLookups))
        .rejects.toMatchObject({ code: 'handler_failed', message: 'fleet list returned a malformed page' })
    }
  })

  it('filters machine workspace listings for MCP and leaves other surfaces untouched', async () => {
    const workspaces = [
      { path: '/repo/mine', repository: null, branch: null, available: true },
      { path: '/repo/other', repository: null, branch: null, available: true }
    ]
    const filtered = await filterFleetResultForAuthority(
      mcpAuthority,
      { op: 'machine.workspaces', machineId: 'mac1', limit: 50 },
      { workspaces, observedAt: 7 },
      {}
    ) as { workspaces: Array<{ path: string }> }
    expect(filtered.workspaces.map((row) => row.path)).toEqual(['/repo/mine'])
    const desktop = createDesktopAuthority()
    const result = { sessions: [{ sessionKey: 'x', cwd: '/repo/other' }], nextCursor: null, total: 1 }
    expect(await filterFleetResultForAuthority(desktop, { op: 'session.list', limit: 20 }, result, {})).toBe(result)
  })
})
