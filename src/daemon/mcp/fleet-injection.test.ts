import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import { EventSink } from '../../host-runtime/orchestration/event-sink'
import type { FleetNotification, FleetPort, FleetRequest, FleetResult } from '../../shared/fleet'
import {
  createDaemonInjection,
  startDaemonInjectionService,
  type DaemonFleetWiring,
  type DaemonInjectionService
} from './injection-service'
import type { AgentCallerIdentity, ToolGroupId } from './tool-group'
import type { SessionMessagingAuthority } from './session-messaging-wiring'

const PEER = `peer:${'f'.repeat(64)}`
const AT = 1_700_000_000_000
let dir = ''
let sink: EventSink
const services: DaemonInjectionService[] = []

function exec(type: string, commandId: string, payload: Record<string, unknown>): void {
  const result = sink.execute({
    type,
    commandId,
    actor: PEER,
    scope: 'local',
    at: AT,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
  expect(result.kind, `${type} ${commandId}`).toBe('accepted')
}

async function rpc(
  url: string,
  credential: string,
  method: string,
  params: Record<string, unknown> = {}
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string; data?: Record<string, unknown> } }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  })
  if (response.status === 401 || response.status === 403) return { error: { code: response.status, message: 'denied' } }
  const body = await response.text()
  if (!body) return { error: { code: response.status, message: 'empty response' } }
  return JSON.parse(body) as { result?: Record<string, unknown>; error?: { code: number; message: string } }
}

async function call(
  url: string,
  credential: string,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ result?: { content?: { text: string }[]; isError?: boolean }; error?: { code: number; message: string; data?: Record<string, unknown> } }> {
  const response = await rpc(url, credential, 'tools/call', { name, arguments: args })
  if (response.error) return { error: response.error }
  return response as never
}

function payload(response: { result?: { content?: { text: string }[]; isError?: boolean }; error?: unknown }): Record<string, unknown> {
  if (response.error) throw new Error(`unexpected rpc error: ${JSON.stringify(response.error)}`)
  return JSON.parse(response.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
}

function isToolError(response: { result?: { isError?: boolean } }): boolean {
  return response.result?.isError === true
}

function toolNames(listed: { result?: Record<string, unknown> }, group?: string): string[] {
  const tools = ((listed.result?.tools ?? []) as { name: string; _meta?: { group?: string } }[])
  return tools.filter((tool) => group === undefined || tool._meta?.group === group).map((tool) => tool.name)
}

const hub = { commitSeq: 0, waitForWake: async () => undefined }
const authority = (): SessionMessagingAuthority => ({ sink, subscribeHub: hub })

const NOTIFICATION: FleetNotification = {
  id: 'n-1',
  kind: 'agent',
  severity: 'info',
  title: 'Schedule fleet',
  body: 'review done',
  scheduleId: 'sched-1',
  runId: 'sched-run-1',
  sessionKey: 'sess-a',
  channels: ['center'],
  createdAt: 1,
  readAt: null
}

function fleetHarness(options: { notify?: boolean } = {}) {
  const requests: FleetRequest[] = []
  const portForCaller = vi.fn<(caller: AgentCallerIdentity) => FleetPort | undefined>((caller) => {
    void caller
    return port
  })
  const notifyFromRun = vi.fn(async (runId: string, summary: { body: string }) => {
    void runId
    void summary
    return NOTIFICATION
  })
  const answer = (request: FleetRequest): unknown => {
    switch (request.op) {
      case 'machine.list':
        return { machines: [] }
      case 'schedule.list':
        return { schedules: [], nextCursor: null, total: 0 }
      case 'session.list':
        return { sessions: [], nextCursor: null, total: 0 }
      case 'session.send':
        return { status: 'rejected', code: 'target_not_allowed', message: 'not allowed' }
      default:
        throw new Error(`unexpected fleet request ${request.op}`)
    }
  }
  const port: FleetPort = {
    async request<R extends FleetRequest>(request: R): Promise<FleetResult<R>> {
      requests.push(request)
      return answer(request) as FleetResult<R>
    }
  }
  const wiring: DaemonFleetWiring = {
    fleetPortForCaller: portForCaller,
    ...(options.notify === false ? {} : { notifyFromRun })
  }
  return { wiring, portForCaller, notifyFromRun, requests, port }
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'scry-fleet-injection-'))
  sink = EventSink.open({ userDataDir: dir, authorizedActors: [PEER] })
  exec('session.create', 'sess-a', { sessionKey: 'sess-a', provider: 'codex', profile: null, cwd: '/w' })
  exec('session.create', 'sess-b', { sessionKey: 'sess-b', provider: 'codex', profile: null, cwd: '/w' })
  exec('session_message.grant', 'g-ab', { callerSessionKey: 'sess-a', targetSessionKey: 'sess-b' })
  exec('run.submit', 'submit-a', {
    runId: 'run-a',
    sessionKey: 'sess-a',
    provider: 'codex',
    profile: null,
    cwd: '/w',
    claimMode: 'immediate',
    promptPreview: 'fleet'
  })
})

afterAll(async () => {
  await Promise.all(services.splice(0).map((service) => service.shutdown()))
  sink?.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('daemon injection registers the fleet group', () => {
  it('advertises, grants and dispatches fleet tools, capabilities and the trusted notify tool', async () => {
    const harness = fleetHarness()
    const service = await createDaemonInjection(authority, dir, () => {}, harness.wiring)
    services.push(service)
    const injection = await service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-fleet-1', providerId: 'codex' })
    expect(injection?.url).toBeTruthy()

    const denied = await rpc(injection!.url!, 'wrong-credential', 'tools/list')
    expect(denied.error?.code).toBe(401)
    expect(harness.portForCaller).not.toHaveBeenCalled()

    const listed = await rpc(injection!.url!, injection!.credential, 'tools/list')
    const names = toolNames(listed)
    for (const name of [
      'scry_schedule_create',
      'scry_schedule_list',
      'scry_schedule_get',
      'scry_schedule_update',
      'scry_schedule_delete',
      'scry_schedule_run',
      'scry_schedule_history',
      'scry_schedule_stop',
      'scry_machine_list',
      'scry_machine_status',
      'scry_machine_workspaces',
      'scry_machine_providers',
      'scry_machine_select',
      'scry_session_create',
      'scry_schedule_notify',
      'scry_session_list',
      'scry_capabilities'
    ]) {
      expect(names, name).toContain(name)
    }
    expect(toolNames(listed, 'fleet')).toHaveLength(15)
    const sessionList = (listed.result?.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[])
      .find((tool) => tool.name === 'scry_session_list')
    expect(sessionList?.inputSchema.properties?.machineId).toMatchObject({ type: 'string', maxLength: 128 })

    const capabilities = payload(await call(injection!.url!, injection!.credential, 'scry_capabilities', {}))
    const groups = capabilities.groups as { id: string; tools: string[]; available: boolean; access: string; schemaVersion: number; limits: Record<string, number> }[]
    const fleet = groups.find((group) => group.id === 'fleet')
    expect(fleet).toMatchObject({ schemaVersion: 1, access: 'write', available: true })
    expect(fleet?.tools).toHaveLength(15)
    expect(fleet?.tools).toContain('scry_schedule_notify')
    expect(fleet?.limits).toEqual({ perRun: 300, perMinute: 90, maxConcurrent: 4, timeoutMs: 30_000 })

    const machines = await call(injection!.url!, injection!.credential, 'scry_machine_list', {})
    expect(isToolError(machines)).toBe(false)
    expect(payload(machines)).toEqual({ machines: [] })
    const caller = harness.portForCaller.mock.calls[0]?.[0]
    expect(caller).toMatchObject({ sessionKey: 'sess-a', providerId: 'codex' })
    expect(typeof caller?.runId).toBe('string')
    expect(harness.requests[0]).toEqual({ op: 'machine.list' })

    const notified = await call(injection!.url!, injection!.credential, 'scry_schedule_notify', { summary: 'review done' })
    expect(isToolError(notified)).toBe(false)
    expect(payload(notified)).toEqual({ status: 'notified', notificationId: 'n-1' })
    expect(harness.notifyFromRun).toHaveBeenCalledWith(caller?.runId, { body: 'review done' })

    const forged = await call(injection!.url!, injection!.credential, 'scry_schedule_notify', {
      summary: 'done',
      runId: 'run-other',
      scheduleId: 'sched-other'
    })
    expect(isToolError(forged)).toBe(true)
    expect(payload(forged).code).toBe('invalid_request')
    expect(harness.notifyFromRun).toHaveBeenCalledTimes(1)

    const refused = await call(injection!.url!, injection!.credential, 'scry_schedule_list', { origin: { kind: 'schedule' } })
    expect(isToolError(refused)).toBe(true)
    expect(payload(refused).code).toBe('invalid_request')
    expect(harness.requests.filter((request) => request.op === 'schedule.list')).toHaveLength(0)
  })

  it('routes remote session tools by machineId while the local no-argument path stays local', async () => {
    const harness = fleetHarness()
    const service = await startDaemonInjectionService({ userDataDir: dir, authority, fleet: harness.wiring })
    services.push(service)
    const injection = await service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-fleet-2', providerId: 'codex' })

    const remote = await call(injection!.url!, injection!.credential, 'scry_session_list', { machineId: 'mac2' })
    expect(isToolError(remote)).toBe(false)
    expect(harness.requests.at(-1)).toEqual({ op: 'session.list', machineId: 'mac2', scope: 'workspace', limit: 20 })

    const remoteSend = await call(injection!.url!, injection!.credential, 'scry_session_send', {
      machineId: 'mac2',
      sessionKey: 'sess-remote',
      message: 'check it',
      clientRequestId: 'req-remote'
    })
    expect(isToolError(remoteSend)).toBe(true)
    expect(payload(remoteSend)).toMatchObject({ code: 'target_not_allowed', message: 'not allowed' })
    expect(harness.requests.at(-1)).toEqual({
      op: 'session.send',
      sessionKey: 'sess-remote',
      machineId: 'mac2',
      message: 'check it',
      clientRequestId: 'req-remote'
    })

    const callsBeforeLocal = harness.portForCaller.mock.calls.length
    const local = await call(injection!.url!, injection!.credential, 'scry_session_list', { scope: 'all' })
    expect(isToolError(local)).toBe(false)
    expect(payload(local).total).toBe(2)
    expect(harness.portForCaller.mock.calls.length).toBe(callsBeforeLocal)
  })

  it('omits the fleet group and its tools when no fleet wiring is supplied', async () => {
    const service = await startDaemonInjectionService({ userDataDir: dir, authority })
    services.push(service)
    const injection = await service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-fleet-none', providerId: 'codex' })

    const listed = await rpc(injection!.url!, injection!.credential, 'tools/list')
    const names = toolNames(listed)
    expect(names).not.toContain('scry_schedule_list')
    expect(names).not.toContain('scry_machine_list')
    expect(names).not.toContain('scry_schedule_notify')
    expect(names).toContain('scry_session_list')

    const capabilities = payload(await call(injection!.url!, injection!.credential, 'scry_capabilities', {}))
    expect(JSON.stringify(capabilities)).not.toContain('"fleet"')

    const unknown = await call(injection!.url!, injection!.credential, 'scry_schedule_list', {})
    expect(unknown.error !== undefined || isToolError(unknown)).toBe(true)
  })

  it('advertises notify only when its trusted sink is wired', async () => {
    const harness = fleetHarness({ notify: false })
    const service = await startDaemonInjectionService({ userDataDir: dir, authority, fleet: harness.wiring })
    services.push(service)
    const injection = await service.ensure({ sessionKey: 'sess-a', providerSessionKey: 'psess-fleet-no-notify', providerId: 'codex' })

    const listed = await rpc(injection!.url!, injection!.credential, 'tools/list')
    expect(toolNames(listed)).toContain('scry_schedule_list')
    expect(toolNames(listed)).not.toContain('scry_schedule_notify')
    const capabilities = payload(await call(injection!.url!, injection!.credential, 'scry_capabilities', {}))
    expect(JSON.stringify(capabilities)).toContain('scry_schedule_list')
    expect(JSON.stringify(capabilities)).not.toContain('scry_schedule_notify')
  })

  it('keeps the fleet group out of sessions whose credential was granted a smaller tool set', async () => {
    const harness = fleetHarness()
    const service = await startDaemonInjectionService({ userDataDir: dir, authority, fleet: harness.wiring })
    services.push(service)
    const narrow = await service.ensure({
      sessionKey: 'sess-a',
      providerSessionKey: 'psess-fleet-narrow',
      providerId: 'codex',
      groups: ['session', 'capabilities'] as readonly ToolGroupId[]
    })

    const listed = await rpc(narrow!.url!, narrow!.credential, 'tools/list')
    expect(toolNames(listed, 'fleet')).toEqual([])
    expect(toolNames(listed)).toContain('scry_session_list')

    const capabilities = payload(await call(narrow!.url!, narrow!.credential, 'scry_capabilities', {}))
    expect(JSON.stringify(capabilities)).not.toContain('"fleet"')

    const denied = await call(narrow!.url!, narrow!.credential, 'scry_machine_list', {})
    expect(denied.error !== undefined || isToolError(denied)).toBe(true)
    expect(harness.portForCaller).not.toHaveBeenCalled()
  })
})
