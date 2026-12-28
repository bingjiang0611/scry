import { describe, expect, it, vi } from 'vitest'
import type {
  FleetNotification,
  FleetPort,
  FleetRequest,
  FleetResult,
  Schedule,
  ScheduleRun,
  ScheduleRunStatus
} from '../../../shared/fleet'
import type { AgentCallerIdentity, ToolCallContext } from '../tool-group'
import {
  FLEET_GROUP_ID,
  FLEET_TOOLS,
  SCHEDULE_NOTIFY_MAX_SUMMARY,
  createFleetToolGroup,
  type FleetToolGroupDeps
} from './fleet'

const CALLER: AgentCallerIdentity = {
  sessionKey: 'sess-a',
  providerSessionKey: 'ps-a',
  providerId: 'codex',
  runId: 'run-a',
  hop: 0,
  grantId: 'grant-1'
}

const DRAFT = {
  name: 'Nightly review',
  prompt: 'review the diff',
  trigger: { kind: 'cron', expression: '0 3 * * *', timezone: 'UTC' },
  workspace: { kind: 'git_repo', repository: 'github.com/acme/scry' },
  models: { preferred: { provider: 'codex', model: 'gpt-5-codex' }, fallbacks: [] }
} as const

function schedule(overrides: Partial<Schedule> = {}): Schedule {
  return {
    id: 's1',
    name: 'Nightly review',
    prompt: 'review the diff',
    trigger: { kind: 'cron', expression: '0 3 * * *', timezone: 'UTC' },
    workspace: { kind: 'git_repo', repository: 'github.com/acme/scry' },
    placement: { mode: 'auto' },
    strict: false,
    models: { preferred: { provider: 'codex', model: 'gpt-5-codex' }, fallbacks: [] },
    notification: { policy: 'failure', channels: ['center'] },
    overlap: 'skip',
    dependsOn: [],
    state: 'active',
    revision: 1,
    origin: { kind: 'agent', sessionKey: 'sess-a' },
    createdAt: 1,
    updatedAt: 1,
    nextRunAt: 2,
    ...overrides
  }
}

function run(status: ScheduleRunStatus, overrides: Partial<ScheduleRun> = {}): ScheduleRun {
  return {
    id: 'run-1',
    scheduleId: 's1',
    trigger: 'manual',
    status,
    scheduledFor: 1,
    queuedFromRunId: null,
    dependencyRunId: null,
    createdAt: 1,
    startedAt: null,
    endedAt: null,
    machineId: 'mac1',
    machineReason: 'auto',
    sessionKey: null,
    runId: null,
    model: null,
    stopReason: null,
    error: null,
    clientRequestId: 'req-1',
    origin: { kind: 'agent', sessionKey: 'sess-a' },
    ...overrides
  }
}

const MACHINE = {
  id: 'mac1',
  name: 'mac1',
  platform: 'macos',
  availability: 'available',
  paired: true,
  lastSeenAt: 1
} as const

function notification(overrides: Partial<FleetNotification> = {}): FleetNotification {
  return {
    id: 'n1',
    kind: 'agent',
    severity: 'info',
    title: 'Schedule review',
    body: 'finished the review',
    scheduleId: 's1',
    runId: 'sched-run-1',
    sessionKey: 'sess-a',
    channels: ['center'],
    createdAt: 1,
    readAt: null,
    ...overrides
  }
}

function port(result: (request: FleetRequest) => unknown): { port: FleetPort; requests: FleetRequest[] } {
  const requests: FleetRequest[] = []
  const fake: FleetPort = {
    async request<R extends FleetRequest>(request: R): Promise<FleetResult<R>> {
      requests.push(request)
      return (await result(request)) as FleetResult<R>
    }
  }
  return { port: fake, requests }
}

function group(deps: FleetToolGroupDeps): ReturnType<typeof createFleetToolGroup> {
  return createFleetToolGroup(deps)
}

function call(tool: string, args: unknown, overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return { caller: CALLER, group: FLEET_GROUP_ID, tool, args, seq: 1, ...overrides }
}

function payload(result: { content: readonly { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>
}

async function invoke(
  tool: string,
  args: unknown,
  result: (request: FleetRequest) => unknown
): Promise<{ result: Awaited<ReturnType<ReturnType<typeof group>['handle']>>; requests: FleetRequest[] }> {
  const { port: fake, requests } = port(result)
  const handled = await group({ fleetPortForCaller: () => fake }).handle(call(tool, args))
  return { result: handled, requests }
}

describe('fleet tool group', () => {
  it('exposes the fleet tools and advertises notify only when a trusted sink is wired', () => {
    const names = FLEET_TOOLS.map((tool) => tool.name)
    expect(names).toEqual([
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
      'scry_session_create'
    ])

    const { port: fake } = port(() => ({}))
    const fleetOnly = group({ fleetPortForCaller: () => fake })
    expect(fleetOnly.id).toBe('fleet')
    expect(fleetOnly.access).toBe('write')
    expect(fleetOnly.tools.map((tool) => tool.name)).toEqual(names)
    expect(fleetOnly.tools.every((tool) => tool.inputSchema.additionalProperties === false)).toBe(true)

    const withNotify = group({
      fleetPortForCaller: () => fake,
      notifyFromRun: async () => notification()
    })
    const notify = withNotify.tools.find((tool) => tool.name === 'scry_schedule_notify')
    expect(notify?.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['summary'],
      properties: { summary: { type: 'string', maxLength: SCHEDULE_NOTIFY_MAX_SUMMARY } }
    })
    expect(Object.keys((notify?.inputSchema.properties ?? {}) as object)).toEqual(['summary'])

    const notifyOnly = group({ notifyFromRun: async () => notification() })
    expect(notifyOnly.tools.map((tool) => tool.name)).toEqual(['scry_schedule_notify'])
    expect(() => createFleetToolGroup({})).toThrow(/fleetPortForCaller or notifyFromRun/)
  })

  it('maps each tool to its fleet request and returns the result', async () => {
    const cases: {
      tool: string
      args: Record<string, unknown>
      expected: Record<string, unknown>
      answer: unknown
      expectPayload?: Record<string, unknown>
    }[] = [
      {
        tool: 'scry_schedule_list',
        args: { state: 'active', limit: 5 },
        expected: { op: 'schedule.list', state: 'active', limit: 5 },
        answer: { schedules: [], nextCursor: null, total: 0 }
      },
      {
        tool: 'scry_schedule_get',
        args: { scheduleId: 's1' },
        expected: { op: 'schedule.get', scheduleId: 's1' },
        answer: { schedule: schedule() },
        expectPayload: { schedule: expect.objectContaining({ id: 's1' }) }
      },
      {
        tool: 'scry_schedule_create',
        args: { clientRequestId: 'req-1', draft: DRAFT },
        expected: {
          op: 'schedule.create',
          clientRequestId: 'req-1',
          draft: {
            ...DRAFT,
            placement: { mode: 'auto' },
            strict: false,
            notification: { policy: 'failure', channels: ['center'] },
            overlap: 'skip',
            dependsOn: []
          }
        },
        answer: { schedule: schedule() },
        expectPayload: { schedule: expect.objectContaining({ id: 's1' }) }
      },
      {
        tool: 'scry_schedule_update',
        args: { scheduleId: 's1', revision: 2, patch: { name: 'Renamed', state: 'paused' }, clientRequestId: 'req-2' },
        expected: {
          op: 'schedule.update',
          scheduleId: 's1',
          revision: 2,
          patch: { name: 'Renamed', state: 'paused' },
          clientRequestId: 'req-2'
        },
        answer: { schedule: schedule({ name: 'Renamed', state: 'paused', revision: 3 }) },
        expectPayload: { schedule: expect.objectContaining({ name: 'Renamed', state: 'paused' }) }
      },
      {
        tool: 'scry_schedule_delete',
        args: { scheduleId: 's1', revision: 2, clientRequestId: 'req-3' },
        expected: { op: 'schedule.delete', scheduleId: 's1', revision: 2, clientRequestId: 'req-3' },
        answer: { deleted: true, scheduleId: 's1' },
        expectPayload: { deleted: true, scheduleId: 's1' }
      },
      {
        tool: 'scry_schedule_run',
        args: { scheduleId: 's1', clientRequestId: 'req-4' },
        expected: { op: 'schedule.run', scheduleId: 's1', clientRequestId: 'req-4' },
        answer: { run: run('running') },
        expectPayload: { run: expect.objectContaining({ status: 'running' }) }
      },
      {
        tool: 'scry_schedule_history',
        args: { scheduleId: 's1', status: ['failed'], from: 10, to: 20, limit: 10 },
        expected: { op: 'schedule.history', scheduleId: 's1', status: ['failed'], from: 10, to: 20, limit: 10 },
        answer: { runs: [run('failed')], nextCursor: null, total: 1 }
      },
      {
        tool: 'scry_schedule_stop',
        args: { scheduleId: 's1', runId: 'run-1', reason: 'cancel', clientRequestId: 'req-5' },
        expected: {
          op: 'schedule.stop',
          scheduleId: 's1',
          runId: 'run-1',
          reason: 'cancel',
          clientRequestId: 'req-5'
        },
        answer: { run: run('stopped', { stopReason: 'user' }) },
        expectPayload: { run: expect.objectContaining({ status: 'stopped' }) }
      },
      {
        tool: 'scry_machine_list',
        args: {},
        expected: { op: 'machine.list' },
        answer: { machines: [MACHINE] }
      },
      {
        tool: 'scry_machine_status',
        args: { machineId: 'mac1' },
        expected: { op: 'machine.status', machineId: 'mac1' },
        answer: { status: { ...MACHINE, providers: [], workspaces: [], activeRunIds: [], observedAt: 2 } }
      },
      {
        tool: 'scry_machine_workspaces',
        args: { machineId: 'mac1', refresh: true },
        expected: { op: 'machine.workspaces', machineId: 'mac1', refresh: true, limit: 50 },
        answer: { workspaces: [], observedAt: 2 }
      },
      {
        tool: 'scry_machine_providers',
        args: { machineId: 'mac1', refresh: false },
        expected: { op: 'machine.providers', machineId: 'mac1', refresh: false },
        answer: { providers: [], observedAt: 2 }
      },
      {
        tool: 'scry_machine_select',
        args: {
          placement: { mode: 'prefer', machineIds: ['mac1'] },
          workspace: { kind: 'git_repo', repository: 'repo' },
          models: { preferred: { provider: 'codex', model: 'gpt-5-codex' }, fallbacks: [] }
        },
        expected: {
          op: 'machine.select',
          placement: { mode: 'prefer', machineIds: ['mac1'] },
          workspace: { kind: 'git_repo', repository: 'repo' },
          models: { preferred: { provider: 'codex', model: 'gpt-5-codex' }, fallbacks: [] }
        },
        answer: {
          selection: {
            machineId: 'mac1',
            reason: 'preferred',
            placementMode: 'prefer',
            candidates: ['mac1'],
            selectedAt: 3
          },
          rejected: []
        }
      },
      {
        tool: 'scry_session_create',
        args: {
          clientRequestId: 'req-6',
          machineId: 'mac1',
          workspace: { kind: 'path', path: '/work/scry' },
          model: { provider: 'codex', model: 'gpt-5-codex' },
          prompt: 'start here',
          title: 'Fleet check'
        },
        expected: {
          op: 'session.create',
          clientRequestId: 'req-6',
          machineId: 'mac1',
          workspace: { kind: 'path', path: '/work/scry' },
          model: { provider: 'codex', model: 'gpt-5-codex' },
          prompt: 'start here',
          title: 'Fleet check'
        },
        answer: {
          session: {
            sessionKey: 'sess-new',
            title: 'Fleet check',
            provider: 'codex',
            profile: null,
            cwd: '/work/scry',
            activeRunId: null,
            status: 'idle',
            machineId: 'mac1'
          }
        },
        expectPayload: { session: expect.objectContaining({ sessionKey: 'sess-new' }) }
      }
    ]

    for (const testCase of cases) {
      const { result, requests } = await invoke(testCase.tool, testCase.args, () => testCase.answer)
      expect(result.isError, `${testCase.tool}: ${JSON.stringify(result)}`).toBeUndefined()
      expect(requests, testCase.tool).toHaveLength(1)
      expect(requests[0], testCase.tool).toEqual(testCase.expected)
      expect(payload(result), testCase.tool).toMatchObject(testCase.expectPayload ?? (testCase.answer as Record<string, unknown>))
    }
  })

  it('rejects invalid and injected arguments before touching the port', async () => {
    const fake = vi.fn()
    const deps = { fleetPortForCaller: () => ({ request: fake }) as FleetPort }
    const handled = group(deps)

    const bad: [string, unknown][] = [
      ['scry_schedule_create', { draft: DRAFT }],
      ['scry_schedule_create', { clientRequestId: 'r', draft: { ...DRAFT, origin: { kind: 'agent' } } }],
      ['scry_schedule_update', { scheduleId: 's1', revision: 1, patch: {}, clientRequestId: 'r' }],
      ['scry_schedule_delete', { scheduleId: 's1', revision: -1, clientRequestId: 'r' }],
      ['scry_schedule_run', { scheduleId: 's1', clientRequestId: 'r', origin: { kind: 'agent', sessionKey: 'x' } }],
      ['scry_schedule_list', { limit: 101 }],
      ['scry_schedule_list', { origin: { kind: 'schedule', scheduleId: 'other', runId: 'x' } }],
      ['scry_schedule_list', { op: 'schedule.delete' }],
      ['scry_schedule_history', { scheduleId: 's1', status: ['done'] }],
      ['scry_schedule_stop', { scheduleId: 's1', runId: 'run-1' }],
      ['scry_machine_status', {}],
      ['scry_machine_select', { placement: { mode: 'fixed' } }],
      ['scry_session_create', { clientRequestId: 'r', machineId: 'mac1', workspace: { kind: 'path', path: '/w' }, model: { provider: 'codex', model: 'm' } }],
      ['scry_session_create', { clientRequestId: 'r', machineId: 'mac1', workspace: { kind: 'path', path: '/w' }, model: { provider: 'codex', model: 'm' }, prompt: 'hi', caller: CALLER }],
      ['scry_machine_list', 'not an object']
    ]
    for (const [tool, args] of bad) {
      const result = await handled.handle(call(tool, args))
      expect(result.isError, `${tool} ${JSON.stringify(args)}`).toBe(true)
      expect(payload(result).code, `${tool} ${JSON.stringify(args)}`).toBe('invalid_request')
    }
    expect(fake).not.toHaveBeenCalled()
  })

  it('refuses a caller without a port and resolves the port for every call', async () => {
    const resolver = vi.fn<(caller: AgentCallerIdentity) => FleetPort | undefined>()
    const noPort = group({ fleetPortForCaller: resolver })
    const refused = await noPort.handle(call('scry_machine_list', {}))
    expect(refused.isError).toBe(true)
    expect(payload(refused).code).toBe('fleet_unavailable')
    expect(resolver).toHaveBeenCalledWith(CALLER)

    const { port: fake } = port(() => ({ machines: [] }))
    resolver.mockReset()
    resolver.mockReturnValue(fake)
    const withPort = group({ fleetPortForCaller: resolver })
    await withPort.handle(call('scry_machine_list', {}))
    await withPort.handle(call('scry_machine_list', {}, { caller: { ...CALLER, runId: 'run-b' } }))
    expect(resolver).toHaveBeenNthCalledWith(1, CALLER)
    expect(resolver).toHaveBeenNthCalledWith(2, { ...CALLER, runId: 'run-b' })
  })

  it('never turns a port failure or an unknown outcome into success', async () => {
    const coded = async () => {
      throw Object.assign(new Error('machine is not paired'), { code: 'machine_not_paired' })
    }
    const codedResult = await invoke('scry_machine_list', {}, coded)
    expect(codedResult.result.isError).toBe(true)
    expect(payload(codedResult.result).code).toBe('machine_not_paired')
    expect(payload(codedResult.result).message).toBe('machine is not paired')

    const timedOut = await invoke('scry_schedule_run', { scheduleId: 's1', clientRequestId: 'r' }, async () => {
      throw new Error('timeout')
    })
    expect(timedOut.result.isError).toBe(true)
    expect(payload(timedOut.result).code).toBe('timeout')

    const thrown = await invoke('scry_schedule_run', { scheduleId: 's1', clientRequestId: 'r' }, async () => {
      throw new Error('socket closed')
    })
    expect(thrown.result.isError).toBe(true)
    expect(payload(thrown.result).code).toBe('fleet_error')

    const unknownRun = await invoke('scry_schedule_run', { scheduleId: 's1', clientRequestId: 'r' }, () => ({
      run: run('unknown')
    }))
    expect(unknownRun.result.isError).toBe(true)
    expect(payload(unknownRun.result).code).toBe('outcome_unknown')
    expect(payload(unknownRun.result).run).toMatchObject({ status: 'unknown' })

    const unknownStop = await invoke('scry_schedule_stop', { scheduleId: 's1', runId: 'run-1', clientRequestId: 'r' }, () => ({
      run: run('unknown')
    }))
    expect(unknownStop.result.isError).toBe(true)
    expect(payload(unknownStop.result).code).toBe('outcome_unknown')

    const unconfirmedDelete = await invoke('scry_schedule_delete', { scheduleId: 's1', revision: 1, clientRequestId: 'r' }, () => ({
      deleted: false,
      scheduleId: 's1'
    }))
    expect(unconfirmedDelete.result.isError).toBe(true)
    expect(payload(unconfirmedDelete.result).code).toBe('outcome_unknown')

    const noSelection = await invoke('scry_machine_select', { placement: { mode: 'auto' } }, () => ({
      selection: null,
      rejected: [{ machineId: 'mac1', reason: 'offline' }]
    }))
    expect(noSelection.result.isError).toBe(true)
    expect(payload(noSelection.result).code).toBe('no_machine_available')
    expect(payload(noSelection.result).rejected).toEqual([{ machineId: 'mac1', reason: 'offline' }])

    const emptyCreate = await invoke('scry_schedule_create', { clientRequestId: 'r', draft: DRAFT }, () => ({}))
    expect(emptyCreate.result.isError).toBe(true)
    expect(payload(emptyCreate.result).code).toBe('outcome_unknown')

    const emptySession = await invoke('scry_session_create', {
      clientRequestId: 'r',
      machineId: 'mac1',
      workspace: { kind: 'path', path: '/w' },
      model: { provider: 'codex', model: 'm' },
      prompt: 'hi'
    }, () => ({}))
    expect(emptySession.result.isError).toBe(true)
    expect(payload(emptySession.result).code).toBe('outcome_unknown')

    const emptyStatus = await invoke('scry_machine_status', { machineId: 'mac1' }, () => ({}))
    expect(emptyStatus.result.isError).toBe(true)
    expect(payload(emptyStatus.result).code).toBe('outcome_unknown')

    const noValue = await invoke('scry_machine_list', {}, () => undefined)
    expect(noValue.result.isError).toBe(true)
    expect(payload(noValue.result).code).toBe('outcome_unknown')

    for (const [tool, args] of [
      ['scry_schedule_list', {}],
      ['scry_schedule_history', { scheduleId: 's1' }],
      ['scry_machine_list', {}],
      ['scry_machine_workspaces', { machineId: 'mac1' }],
      ['scry_machine_providers', { machineId: 'mac1' }]
    ] as [string, Record<string, unknown>][]) {
      const malformed = await invoke(tool, args, () => ({}))
      expect(malformed.result.isError, tool).toBe(true)
      expect(payload(malformed.result).code, tool).toBe('outcome_unknown')
    }
  })
})

describe('scry_schedule_notify', () => {
  function notifyGroup(notificationResult: FleetNotification | null | (() => Promise<FleetNotification | null>)) {
    const notifyFromRun = vi.fn(async (runId: string, summary: { body: string }) => {
      void runId
      void summary
      return typeof notificationResult === 'function' ? await notificationResult() : notificationResult
    })
    return { notifyFromRun, handle: group({ notifyFromRun }) }
  }

  it('passes the resolved run id and summary to the trusted sink', async () => {
    const { notifyFromRun, handle } = notifyGroup(notification())
    const result = await handle.handle(call('scry_schedule_notify', { summary: 'finished the review' }))
    expect(result.isError).toBeUndefined()
    expect(notifyFromRun).toHaveBeenCalledWith(CALLER.runId, { body: 'finished the review' })
    expect(payload(result)).toEqual({ status: 'notified', notificationId: 'n1' })
  })

  it('returns the existing notification when the scheduler stores a run notification once', async () => {
    const { notifyFromRun, handle } = notifyGroup(notification())
    const first = await handle.handle(call('scry_schedule_notify', { summary: 'first' }))
    const second = await handle.handle(call('scry_schedule_notify', { summary: 'second' }))
    expect(payload(first)).toEqual({ status: 'notified', notificationId: 'n1' })
    expect(payload(second)).toEqual({ status: 'notified', notificationId: 'n1' })
    expect(notifyFromRun).toHaveBeenNthCalledWith(1, CALLER.runId, { body: 'first' })
    expect(notifyFromRun).toHaveBeenNthCalledWith(2, CALLER.runId, { body: 'second' })
  })

  it('refuses run or schedule identity arguments and invalid summaries', async () => {
    const { notifyFromRun, handle } = notifyGroup(notification())
    for (const args of [
      { summary: 'done', runId: 'run-other' },
      { summary: 'done', scheduleId: 's-other' },
      { summary: 'done', origin: { kind: 'schedule', scheduleId: 's', runId: 'r' } },
      { summary: '   ' },
      { summary: 'x'.repeat(SCHEDULE_NOTIFY_MAX_SUMMARY + 1) },
      {}
    ]) {
      const result = await handle.handle(call('scry_schedule_notify', args))
      expect(result.isError, JSON.stringify(args)).toBe(true)
      expect(payload(result).code, JSON.stringify(args)).toBe('invalid_request')
    }
    expect(notifyFromRun).not.toHaveBeenCalled()
  })

  it('reports scheduler rejections, unknown outcomes and failures as errors', async () => {
    const rejected = notifyGroup(null)
    const rejectedResult = await rejected.handle.handle(call('scry_schedule_notify', { summary: 'done' }))
    expect(rejectedResult.isError).toBe(true)
    expect(payload(rejectedResult).code).toBe('notify_rejected')

    const unknown = notifyGroup({} as never)
    const unknownResult = await unknown.handle.handle(call('scry_schedule_notify', { summary: 'done' }))
    expect(unknownResult.isError).toBe(true)
    expect(payload(unknownResult).code).toBe('outcome_unknown')

    const noId = notifyGroup(notification({ id: '' }))
    const noIdResult = await noId.handle.handle(call('scry_schedule_notify', { summary: 'done' }))
    expect(noIdResult.isError).toBe(true)
    expect(payload(noIdResult).code).toBe('outcome_unknown')

    const malformed = notifyGroup(() => Promise.resolve(undefined as never))
    const malformedResult = await malformed.handle.handle(call('scry_schedule_notify', { summary: 'done' }))
    expect(malformedResult.isError).toBe(true)
    expect(payload(malformedResult).code).toBe('outcome_unknown')

    const throwing = notifyGroup(async () => {
      throw Object.assign(new Error('store unavailable'), { code: 'fleet_store_unavailable' })
    })
    const throwingResult = await throwing.handle.handle(call('scry_schedule_notify', { summary: 'done' }))
    expect(throwingResult.isError).toBe(true)
    expect(payload(throwingResult).code).toBe('fleet_store_unavailable')
  })

  it('returns unavailable when no sink is wired and refuses unknown tools', async () => {
    const { port: fake } = port(() => ({}))
    const fleetOnly = group({ fleetPortForCaller: () => fake })
    const result = await fleetOnly.handle(call('scry_schedule_notify', { summary: 'done' }))
    // The fleet-only group does not advertise the tool, so the handler refuses it too.
    expect(result.isError).toBe(true)
    expect(payload(result).code).toBe('invalid_request')

    const notifyOnly = group({ notifyFromRun: async () => notification() })
    const other = await notifyOnly.handle(call('scry_schedule_list', {}))
    expect(other.isError).toBe(true)
    expect(payload(other).code).toBe('invalid_request')
  })
})
