import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  FleetNotification,
  FleetNotificationPage,
  FleetRequest,
  FleetScheduleRunPage,
  Schedule,
  ScheduleDraft,
  ScheduleRun
} from '../shared/fleet'
import { ProviderRegistry } from '../main/providers/registry'
import { cleanupTempDirs } from './host-process.fixtures'
import { startTestDaemon, type TestDaemon } from './host-process.harness'

afterEach(() => {
  cleanupTempDirs()
  vi.restoreAllMocks()
})

async function poll<T>(read: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined || Date.now() >= deadline) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function until<T>(read: () => Promise<T | undefined>, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (value !== undefined || Date.now() >= deadline) return value
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function waitForAvailableMachine(daemon: TestDaemon, localId: string): Promise<void> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const reply = await daemon.localOp('fleetDesktop', 'request', [{ op: 'machine.status', machineId: localId }])
    if (reply.error) throw new Error(JSON.stringify(reply.error))
    const status = (reply.result as { status: { availability: string } }).status
    if (status.availability === 'available') return
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error('local machine did not become available')
}

function agentScheduleDraft(input: {
  localId: string
  workspace: string
  name: string
  prompt: string
  at: number
  policy?: 'agent' | 'never' | 'failure'
}): ScheduleDraft {
  return {
    name: input.name,
    prompt: input.prompt,
    trigger: { kind: 'once', at: input.at },
    workspace: { kind: 'machine_paths', paths: { [input.localId]: input.workspace } },
    placement: { mode: 'auto' },
    strict: false,
    models: { preferred: { provider: 'codex', model: 'smoke-model' }, fallbacks: [] },
    notification: { policy: input.policy ?? 'agent', channels: ['center'] },
    overlap: 'skip',
    dependsOn: []
  }
}

interface InjectionEndpoint {
  url: string
  credential: string
}

async function rpc(
  endpoint: InjectionEndpoint,
  method: string,
  params: Record<string, unknown> = {}
): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const response = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${endpoint.credential}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
  })
  if (response.status === 401 || response.status === 403) return { error: { code: response.status, message: 'denied' } }
  return await response.json() as { result?: Record<string, unknown>; error?: { code: number; message: string } }
}

async function toolCall(
  endpoint: InjectionEndpoint,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ result?: { content?: { text: string }[]; isError?: boolean }; error?: { code: number; message: string } }> {
  const reply = await rpc(endpoint, 'tools/call', { name, arguments: args })
  if (reply.error) return { error: reply.error }
  return reply as never
}

function parseToolResult(response: { result?: { content?: { text: string }[]; isError?: boolean } }): {
  isError: boolean
  value: Record<string, unknown>
} {
  return {
    isError: response.result?.isError === true,
    value: JSON.parse(response.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>
  }
}

async function notifications(daemon: TestDaemon): Promise<FleetNotification[]> {
  const reply = await daemon.localOp('fleetDesktop', 'request', [{ op: 'notification.list', limit: 100 }])
  if (reply.error) throw new Error(JSON.stringify(reply.error))
  return (reply.result as FleetNotificationPage).notifications
}

async function history(daemon: TestDaemon, scheduleId: string): Promise<ScheduleRun[]> {
  const reply = await daemon.localOp('fleetDesktop', 'request', [{ op: 'schedule.history', scheduleId }])
  if (reply.error) throw new Error(JSON.stringify(reply.error))
  return (reply.result as FleetScheduleRunPage).runs
}

describe('scheduled agent uses the daemon built-in MCP endpoint for fleet tools', () => {
  it('notifies from the active scheduled run once and refuses a normal session', async () => {
    const spy = vi.spyOn(ProviderRegistry.prototype, 'run')
    const daemon = await startTestDaemon()
    try {
      const localId = daemon.host.fleet!.localId
      await daemon.localOp('fleetDesktop', 'request', [{ op: 'machine.providers', machineId: localId, refresh: true }])
      await waitForAvailableMachine(daemon, localId)

      const marker = `scheduled-notify-${randomUUID().slice(0, 8)}`
      const schedulePrompt = `side chat hold ${marker}`
      const create = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.create',
        clientRequestId: `${marker}-create`,
        draft: agentScheduleDraft({
          localId,
          workspace: daemon.workspace,
          name: 'Scheduled agent notify',
          prompt: schedulePrompt,
          at: Date.now() + 1_000
        })
      } satisfies FleetRequest])
      expect(create.error).toBeUndefined()
      const schedule = (create.result as { schedule: Schedule }).schedule

      const scheduleRun = await until(async () => {
        const runs = await history(daemon, schedule.id)
        const current = runs[0]
        return current && current.status === 'running' && current.sessionKey && current.runId ? current : undefined
      }, 30_000)
      expect(scheduleRun, 'the once schedule should start and stay running').toBeDefined()

      const scheduledRun = await poll(() => {
        const call = spy.mock.calls.find(([, request]) => request.prompt === schedulePrompt && request.orchestration)
        return call?.[1]
      }, 20_000)
      expect(scheduledRun, 'the scheduled run should reach the Provider').toBeDefined()
      expect(scheduledRun!.orchestration).toMatchObject({ tier: 'in-memory', serverName: 'scry_mcp' })
      expect(scheduledRun!.orchestration!.credential).toHaveLength(64)
      const endpoint: InjectionEndpoint = {
        url: scheduledRun!.orchestration!.url,
        credential: scheduledRun!.orchestration!.credential
      }

      const sink = daemon.host.orchestrationAuthority!.sink
      const projected = await poll(() => sink.getRun(scheduleRun!.runId!), 10_000)
      expect(projected, 'the scheduled run projection should expose a run row').toBeDefined()
      expect(projected!.runId).toBe(scheduleRun!.runId)
      // The App / Provider run id differs from the internal orchestration run id the scheduler stores.
      expect(projected!.appRunId).toBe(scheduledRun!.runId)
      expect(projected!.appRunId).not.toBe(scheduleRun!.runId)

      const tools = await rpc(endpoint, 'tools/list', {})
      expect(tools.error).toBeUndefined()
      const names = ((tools.result?.tools ?? []) as { name: string }[]).map((tool) => tool.name)
      expect(names).toEqual(expect.arrayContaining(['scry_schedule_list', 'scry_schedule_notify']))

      const listed = parseToolResult(await toolCall(endpoint, 'scry_schedule_list', {}))
      expect(listed.isError, JSON.stringify(listed.value)).toBe(false)
      expect((listed.value.schedules as Array<{ id: string }> | undefined)?.some((item) => item.id === schedule.id)).toBe(true)

      // Codex default constrains the OS sandbox. A fallback that loses it must not run unattended.
      expect(projected).toMatchObject({ provider: 'codex', permissionMode: 'default' })
      const draft = agentScheduleDraft({
        localId, workspace: daemon.workspace, name: 'Permission check', prompt: marker, at: Date.now() + 3_600_000
      })
      const wider = { provider: 'claude' as const, model: 'smoke-model' }
      const clientRequestId = `${marker}-guarded`
      const refused = parseToolResult(await toolCall(endpoint, 'scry_schedule_create', {
        clientRequestId, draft: { ...draft, models: { ...draft.models, fallbacks: [wider] } }
      }))
      expect(refused).toMatchObject({ isError: true, value: { code: 'permission_wider_than_caller' } })
      const direct = parseToolResult(await toolCall(endpoint, 'scry_session_create', {
        clientRequestId, machineId: localId, model: wider,
        workspace: { kind: 'path', path: daemon.workspace }, prompt: marker
      }))
      expect(direct).toMatchObject({ isError: true, value: { code: 'permission_wider_than_caller' } })
      const allowed = parseToolResult(await toolCall(endpoint, 'scry_schedule_create', { clientRequestId, draft }))
      expect(allowed).toMatchObject({ isError: false, value: { schedule: { models: draft.models } } })
      const storedPlan = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.get', scheduleId: (allowed.value.schedule as Schedule).id
      }])
      expect(storedPlan.result.schedule.models).toEqual(draft.models)

      const notified = parseToolResult(await toolCall(endpoint, 'scry_schedule_notify', { summary: 'scheduled check passed' }))
      expect(notified.isError, JSON.stringify(notified.value)).toBe(false)
      expect(notified.value).toEqual({ status: 'notified', notificationId: expect.stringMatching(/^ntf_/) })

      const stored = await notifications(daemon)
      const agentNotifications = stored.filter((item) => item.kind === 'agent')
      expect(agentNotifications).toHaveLength(1)
      expect(agentNotifications[0]).toMatchObject({
        scheduleId: schedule.id,
        runId: scheduleRun!.id,
        sessionKey: scheduleRun!.sessionKey,
        body: 'scheduled check passed',
        channels: ['center']
      })

      const again = parseToolResult(await toolCall(endpoint, 'scry_schedule_notify', { summary: 'second attempt' }))
      expect(again.isError).toBe(false)
      expect(again.value).toEqual({ status: 'notified', notificationId: agentNotifications[0]!.id })
      expect((await notifications(daemon)).filter((item) => item.kind === 'agent')).toHaveLength(1)

      // A scheduled run whose policy is not `agent` cannot use the agent notification sink.
      const policyPrompt = `side chat hold policy-${marker}`
      const policyCreate = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.create',
        clientRequestId: `${marker}-policy-create`,
        draft: agentScheduleDraft({
          localId,
          workspace: daemon.workspace,
          name: 'Failure notify only',
          prompt: policyPrompt,
          at: Date.now() + 1_000,
          policy: 'failure'
        })
      } satisfies FleetRequest])
      expect(policyCreate.error).toBeUndefined()
      const policySchedule = (policyCreate.result as { schedule: Schedule }).schedule
      const policyRun = await until(async () => {
        const runs = await history(daemon, policySchedule.id)
        const current = runs[0]
        return current && current.status === 'running' && current.runId ? current : undefined
      }, 20_000)
      expect(policyRun, 'the failure-only schedule should be running').toBeDefined()
      const policyCall = await poll(() => {
        const call = spy.mock.calls.find(([, request]) => request.prompt === policyPrompt && request.orchestration)
        return call?.[1]
      }, 15_000)
      expect(policyCall?.orchestration).toBeDefined()
      const policyEndpoint: InjectionEndpoint = {
        url: policyCall!.orchestration!.url,
        credential: policyCall!.orchestration!.credential
      }
      const policyDenied = parseToolResult(await toolCall(policyEndpoint, 'scry_schedule_notify', { summary: 'not allowed' }))
      expect(policyDenied.isError).toBe(true)
      expect(policyDenied.value.code).toBe('notify_rejected')
      expect((await notifications(daemon)).filter((item) => item.kind === 'agent')).toHaveLength(1)
      const policyStop = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.stop',
        scheduleId: policySchedule.id,
        runId: policyRun!.id,
        clientRequestId: `${marker}-policy-stop`
      } satisfies FleetRequest])
      expect(policyStop.error).toBeUndefined()

      // A normal (non-scheduled) conversation run cannot borrow the scheduled sink.
      const conversationId = (await daemon.localOp('conversation', 'create', [daemon.workspace])).result.id
      const preview = (await daemon.localOp('conversation', 'preview', [conversationId, { providerId: 'codex' }])).result
      const normalPrompt = `side chat hold normal-${marker}`
      const sent = await daemon.localOp('conversation', 'send', [{
        conversationId,
        providerId: 'codex',
        commandId: randomUUID(),
        prompt: normalPrompt,
        selectedItems: [],
        expectedRevision: preview.revision,
        expectedContinuationKey: preview.target.continuationKey
      }])
      expect(sent.error).toBeUndefined()
      const normalRun = await poll(() => {
        const call = spy.mock.calls.find(([, request]) => request.prompt === normalPrompt && request.orchestration)
        return call?.[1]
      }, 20_000)
      expect(normalRun, 'the normal session run should reach the Provider').toBeDefined()
      const normalEndpoint: InjectionEndpoint = {
        url: normalRun!.orchestration!.url,
        credential: normalRun!.orchestration!.credential
      }
      const forged = parseToolResult(await toolCall(normalEndpoint, 'scry_schedule_notify', { summary: 'forged' }))
      expect(forged.isError).toBe(true)
      expect(forged.value.code).toBe('notify_rejected')
      expect((await notifications(daemon)).filter((item) => item.kind === 'agent')).toHaveLength(1)

      // Stopping the run revokes its endpoint: the old credential can no longer notify.
      const stopReply = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.stop',
        scheduleId: schedule.id,
        runId: scheduleRun!.id,
        clientRequestId: `${marker}-stop`
      } satisfies FleetRequest])
      expect(stopReply.error).toBeUndefined()
      const revoked = await until(async () => {
        const reply = await toolCall(endpoint, 'scry_schedule_notify', { summary: 'after stop' })
        return reply.error?.code === 401 ? reply : undefined
      }, 20_000)
      expect(revoked, 'a stopped scheduled run should lose its MCP endpoint').toEqual({ error: { code: 401, message: 'denied' } })
      expect((await notifications(daemon)).filter((item) => item.kind === 'agent')).toHaveLength(1)

      const stopped = await until(async () => {
        const runs = await history(daemon, schedule.id)
        const current = runs[0]
        return current && current.status !== 'running' ? current : undefined
      }, 10_000)
      expect(stopped).toBeDefined()

      await daemon.request({ op: 'stop', runId: sent.result.runId })
    } finally {
      await daemon.dispose()
    }
  }, 90_000)
})
