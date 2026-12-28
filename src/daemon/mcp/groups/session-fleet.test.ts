import { describe, expect, it, vi } from 'vitest'
import type { FleetPort, FleetRequest, FleetResult } from '../../../shared/fleet'
import type { SessionMessageResult } from '../../../shared/session-messaging'
import type { AgentCallerIdentity, ToolCallContext } from '../tool-group'
import {
  createSessionToolGroup,
  type SessionListPage,
  type SessionMessageCommands,
  type SessionReadPage,
  type SessionToolSource,
  type SessionWaitState
} from './session'

const CALLER: AgentCallerIdentity = {
  sessionKey: 'sess-a',
  providerSessionKey: 'ps-a',
  providerId: 'codex',
  runId: 'run-a',
  hop: 0,
  grantId: 'grant-1'
}

const MACHINE = 'mac2'

function localSource(overrides: Partial<SessionToolSource> = {}): SessionToolSource & { [K: string]: ReturnType<typeof vi.fn> } {
  const list: SessionListPage = { sessions: [], nextCursor: null, total: 0 }
  const read: SessionReadPage = {
    session: {
      sessionKey: 'sess-b',
      title: 'B',
      provider: 'codex',
      profile: null,
      cwd: '/w',
      activeRunId: null,
      status: 'idle'
    },
    items: [],
    nextSeq: null,
    hasMore: false
  }
  const state: SessionWaitState = {
    sessionKey: 'sess-b',
    runId: null,
    state: 'idle',
    lifecycle: 'idle',
    seq: 5,
    activeRunId: null,
    pendingQuestions: 0
  }
  return {
    listSessions: vi.fn(() => list),
    readSession: vi.fn(() => read),
    readItem: vi.fn(() => undefined),
    readState: vi.fn(() => state),
    commitSeq: vi.fn(() => 5),
    waitForChange: vi.fn(async () => {}),
    ...overrides
  } as SessionToolSource & { [K: string]: ReturnType<typeof vi.fn> }
}

function localCommands(overrides: Partial<SessionMessageCommands> = {}): SessionMessageCommands & { [K: string]: ReturnType<typeof vi.fn> } {
  return {
    send: vi.fn(async (): Promise<SessionMessageResult> => ({
      status: 'accepted',
      runId: 'run-b',
      messageId: 'm1',
      delivery: 'queued',
      hop: 1,
      grantId: 'grant-1',
      seq: 4
    })),
    interrupt: vi.fn(async () => ({
      status: 'accepted' as const,
      result: { runId: 'run-b', status: 'interrupt_requested' as const, seq: 4 }
    })),
    ...overrides
  } as SessionMessageCommands & { [K: string]: ReturnType<typeof vi.fn> }
}

function remotePort(answer: (request: FleetRequest) => unknown): {
  port: FleetPort
  requests: FleetRequest[]
} {
  const requests: FleetRequest[] = []
  const port: FleetPort = {
    async request<R extends FleetRequest>(request: R): Promise<FleetResult<R>> {
      requests.push(request)
      return (await answer(request)) as FleetResult<R>
    }
  }
  return { port, requests }
}

function call(tool: string, args: unknown): ToolCallContext {
  return { caller: CALLER, group: 'session', tool, args, seq: 1 }
}

function payload(result: { content: readonly { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>
}

describe('session tools keep the local path when machineId is absent', () => {
  it('never resolves a fleet port for local list, read, send, wait or interrupt', async () => {
    const source = localSource()
    const commands = localCommands()
    const resolver = vi.fn()
    const group = createSessionToolGroup({ source, commands, fleetPortForCaller: resolver })

    await group.handle(call('scry_session_list', {}))
    await group.handle(call('scry_session_read', { sessionKey: 'sess-b' }))
    const sent = await group.handle(call('scry_session_send', { sessionKey: 'sess-b', message: 'hi', clientRequestId: 'r1' }))
    await group.handle(call('scry_session_wait', { sessionKey: 'sess-b', sinceSeq: 0 }))
    const interrupted = await group.handle(call('scry_session_interrupt', { sessionKey: 'sess-b' }))

    expect(source.listSessions).toHaveBeenCalledOnce()
    expect(source.readSession).toHaveBeenCalledOnce()
    expect(commands.send).toHaveBeenCalledOnce()
    expect(source.readState).toHaveBeenCalledOnce()
    expect(commands.interrupt).toHaveBeenCalledOnce()
    expect(sent.isError).toBeUndefined()
    expect(interrupted.isError).toBeUndefined()
    expect(resolver).not.toHaveBeenCalled()
  })
})

describe('session tools route machineId calls through the fleet port', () => {
  it('forwards list, read, send, wait and interrupt with the optional machineId', async () => {
    const source = localSource()
    const commands = localCommands()
    const resolver = vi.fn(() => port)
    const { port, requests } = remotePort((request) => {
      switch (request.op) {
        case 'session.list':
          return {
            sessions: [
              {
                sessionKey: 'sess-remote',
                title: 'Remote',
                provider: 'codex',
                profile: null,
                cwd: '/remote',
                activeRunId: null,
                lastRunOutcome: null,
                pendingQuestions: 0,
                revSeq: 2,
                machineId: MACHINE
              }
            ],
            nextCursor: null,
            total: 1
          }
        case 'session.read':
          return {
            session: {
              sessionKey: 'sess-remote',
              title: 'Remote',
              provider: 'codex',
              profile: null,
              cwd: '/remote',
              activeRunId: null,
              status: 'idle',
              machineId: MACHINE
            },
            items: [],
            nextSeq: null,
            hasMore: false
          }
        case 'session.send':
          return {
            status: 'accepted',
            runId: 'run-remote',
            messageId: 'm-remote',
            delivery: 'queued',
            hop: 1,
            grantId: 'g-remote',
            seq: 6
          }
        case 'session.wait':
          return {
            sessionKey: 'sess-remote',
            runId: 'run-remote',
            state: 'running',
            lifecycle: 'dispatched',
            seq: 6,
            activeRunId: 'run-remote',
            pendingQuestions: 0,
            timedOut: true,
            next: 'call_again'
          }
        case 'session.interrupt':
          return { status: 'accepted', sessionKey: 'sess-remote', runId: 'run-remote', scope: 'run', stoppedAt: 7 }
        default:
          throw new Error(`unexpected ${request.op}`)
      }
    })
    const group = createSessionToolGroup({ source, commands, fleetPortForCaller: resolver })

    const listed = await group.handle(call('scry_session_list', { machineId: MACHINE, scope: 'all', provider: 'codex', status: ['running'], limit: 5 }))
    expect(listed.isError).toBeUndefined()
    expect(payload(listed).total).toBe(1)
    expect(requests[0]).toEqual({
      op: 'session.list',
      machineId: MACHINE,
      scope: 'all',
      provider: 'codex',
      status: ['running'],
      limit: 5
    })

    const read = await group.handle(
      call('scry_session_read', { sessionKey: 'sess-remote', machineId: MACHINE, view: 'activity', afterSeq: 2, limit: 5, maxCharsPerItem: 100 })
    )
    expect(read.isError).toBeUndefined()
    expect(requests[1]).toEqual({
      op: 'session.read',
      sessionKey: 'sess-remote',
      machineId: MACHINE,
      view: 'activity',
      afterSeq: 2,
      limit: 5,
      maxCharsPerItem: 100
    })

    const sent = await group.handle(
      call('scry_session_send', { sessionKey: 'sess-remote', machineId: MACHINE, message: 'hello', mode: 'steer', clientRequestId: 'r2' })
    )
    expect(sent.isError).toBeUndefined()
    expect(payload(sent)).toMatchObject({ status: 'accepted', delivery: 'queued' })
    expect(requests[2]).toEqual({
      op: 'session.send',
      sessionKey: 'sess-remote',
      machineId: MACHINE,
      message: 'hello',
      mode: 'steer',
      clientRequestId: 'r2'
    })

    const waited = await group.handle(
      call('scry_session_wait', { sessionKey: 'sess-remote', machineId: MACHINE, runId: 'run-remote', sinceSeq: 3, timeoutMs: 1000, until: 'turn_settled' })
    )
    expect(waited.isError).toBeUndefined()
    expect(payload(waited)).toMatchObject({ timedOut: true, next: 'call_again' })
    expect(requests[3]).toEqual({
      op: 'session.wait',
      sessionKey: 'sess-remote',
      machineId: MACHINE,
      runId: 'run-remote',
      sinceSeq: 3,
      timeoutMs: 1000,
      until: 'turn_settled'
    })

    const interrupted = await group.handle(
      call('scry_session_interrupt', { sessionKey: 'sess-remote', machineId: MACHINE, scope: 'session', reason: 'cancel' })
    )
    expect(interrupted.isError).toBeUndefined()
    expect(payload(interrupted)).toMatchObject({ status: 'accepted', scope: 'run', runId: 'run-remote' })
    expect(requests[4]).toEqual({
      op: 'session.interrupt',
      sessionKey: 'sess-remote',
      machineId: MACHINE,
      scope: 'session',
      reason: 'cancel'
    })

    expect(source.listSessions).not.toHaveBeenCalled()
    expect(source.readSession).not.toHaveBeenCalled()
    expect(source.readState).not.toHaveBeenCalled()
    expect(commands.send).not.toHaveBeenCalled()
    expect(commands.interrupt).not.toHaveBeenCalled()
    expect(resolver).toHaveBeenCalledTimes(5)
    expect(resolver).toHaveBeenCalledWith(CALLER)
  })

  it('defaults the remote list scope to workspace, read view to turns and interrupt scope to run', async () => {
    const { port, requests } = remotePort((request) => {
      switch (request.op) {
        case 'session.list':
          return { sessions: [], nextCursor: null, total: 0 }
        case 'session.read':
          return {
            session: {
              sessionKey: 'sess-r',
              title: null,
              provider: null,
              profile: null,
              cwd: null,
              activeRunId: null,
              status: 'idle',
              machineId: MACHINE
            },
            items: [],
            nextSeq: null,
            hasMore: false
          }
        case 'session.interrupt':
          return { status: 'accepted', sessionKey: 'sess-r', runId: null, scope: 'run', stoppedAt: 1 }
        default:
          throw new Error(`unexpected ${request.op}`)
      }
    })
    const group = createSessionToolGroup({
      source: localSource(),
      commands: localCommands(),
      fleetPortForCaller: () => port
    })
    await group.handle(call('scry_session_list', { machineId: MACHINE }))
    await group.handle(call('scry_session_read', { machineId: MACHINE, sessionKey: 'sess-r' }))
    await group.handle(call('scry_session_interrupt', { machineId: MACHINE, sessionKey: 'sess-r' }))
    expect(requests[0]).toEqual({ op: 'session.list', machineId: MACHINE, scope: 'workspace', limit: 20 })
    expect(requests[1]).toEqual({
      op: 'session.read',
      sessionKey: 'sess-r',
      machineId: MACHINE,
      view: 'turns',
      limit: 20,
      maxCharsPerItem: 2000
    })
    expect(requests[2]).toEqual({ op: 'session.interrupt', sessionKey: 'sess-r', machineId: MACHINE, scope: 'run' })
  })

  it('validates remote arguments before calling the port', async () => {
    const resolver = vi.fn()
    const group = createSessionToolGroup({ source: localSource(), commands: localCommands(), fleetPortForCaller: resolver })
    const bad: [string, unknown][] = [
      ['scry_session_list', { machineId: MACHINE, limit: 101 }],
      ['scry_session_read', { machineId: MACHINE, sessionKey: 'sess-r', limit: 51 }],
      ['scry_session_read', { machineId: MACHINE, sessionKey: 'sess-r', itemId: 'other:1' }],
      ['scry_session_read', { machineId: MACHINE, sessionKey: 'sess-r', textOffset: 1 }],
      ['scry_session_send', { machineId: MACHINE, sessionKey: 'sess-r', message: 'x' }],
      ['scry_session_send', { machineId: MACHINE, sessionKey: 'sess-r', message: 'x', clientRequestId: 'r', mode: 'broadcast' }],
      ['scry_session_wait', { machineId: MACHINE, sessionKey: 'sess-r', timeoutMs: 25_001 }],
      ['scry_session_interrupt', { machineId: MACHINE, sessionKey: 'sess-r', reason: 'r'.repeat(501) }],
      ['scry_session_list', { machineId: MACHINE, origin: { kind: 'agent' } }],
      ['scry_session_read', { machineId: '' }],
      ['scry_session_send', { machineId: 7, sessionKey: 'sess-r', message: 'x', clientRequestId: 'r' }]
    ]
    for (const [tool, args] of bad) {
      const result = await group.handle(call(tool, args))
      expect(result.isError, `${tool} ${JSON.stringify(args)}`).toBe(true)
      expect(payload(result).code, `${tool} ${JSON.stringify(args)}`).toBe('invalid_request')
    }
    expect(resolver).not.toHaveBeenCalled()
  })

  it('refuses machineId calls without a port and never falls back to local state', async () => {
    const source = localSource()
    const commands = localCommands()
    const group = createSessionToolGroup({ source, commands })
    const calls: [string, Record<string, unknown>][] = [
      ['scry_session_list', { machineId: MACHINE }],
      ['scry_session_read', { machineId: MACHINE, sessionKey: 'sess-b' }],
      ['scry_session_send', { machineId: MACHINE, sessionKey: 'sess-b', message: 'hi', clientRequestId: 'r' }],
      ['scry_session_wait', { machineId: MACHINE, sessionKey: 'sess-b' }],
      ['scry_session_interrupt', { machineId: MACHINE, sessionKey: 'sess-b' }]
    ]
    for (const [tool, args] of calls) {
      const result = await group.handle(call(tool, args))
      expect(result.isError, tool).toBe(true)
      expect(payload(result).code, tool).toBe('fleet_unavailable')
    }
    expect(source.listSessions).not.toHaveBeenCalled()
    expect(source.readSession).not.toHaveBeenCalled()
    expect(commands.send).not.toHaveBeenCalled()
    expect(commands.interrupt).not.toHaveBeenCalled()
  })

  it('surfaces remote rejections, unknowns and port failures as errors', async () => {
    const build = (answer: (request: FleetRequest) => unknown) => {
      const { port } = remotePort(answer)
      return createSessionToolGroup({
        source: localSource(),
        commands: localCommands(),
        fleetPortForCaller: () => port
      })
    }

    const rejectedSend = await build(() => ({
      status: 'rejected',
      code: 'target_not_allowed',
      message: 'not allowed',
      retryAfterMs: 1500
    })).handle(call('scry_session_send', { machineId: MACHINE, sessionKey: 's', message: 'x', clientRequestId: 'r' }))
    expect(rejectedSend.isError).toBe(true)
    expect(payload(rejectedSend)).toMatchObject({ code: 'target_not_allowed', message: 'not allowed', retryAfterMs: 1500 })

    const unknownSend = await build(() => ({ status: 'mystery' })).handle(
      call('scry_session_send', { machineId: MACHINE, sessionKey: 's', message: 'x', clientRequestId: 'r' })
    )
    expect(unknownSend.isError).toBe(true)
    expect(payload(unknownSend).code).toBe('outcome_unknown')

    const unconfirmedInterrupt = await build(() => ({ status: 'maybe' })).handle(
      call('scry_session_interrupt', { machineId: MACHINE, sessionKey: 's' })
    )
    expect(unconfirmedInterrupt.isError).toBe(true)
    expect(payload(unconfirmedInterrupt).code).toBe('outcome_unknown')

    const emptyWait = await build(() => undefined).handle(call('scry_session_wait', { machineId: MACHINE, sessionKey: 's' }))
    expect(emptyWait.isError).toBe(true)
    expect(payload(emptyWait).code).toBe('outcome_unknown')

    const emptyRead = await build(() => undefined).handle(call('scry_session_read', { machineId: MACHINE, sessionKey: 's' }))
    expect(emptyRead.isError).toBe(true)
    expect(payload(emptyRead).code).toBe('outcome_unknown')

    const malformedList = await build(() => ({})).handle(call('scry_session_list', { machineId: MACHINE }))
    expect(malformedList.isError).toBe(true)
    expect(payload(malformedList).code).toBe('outcome_unknown')

    const malformedRead = await build(() => ({})).handle(call('scry_session_read', { machineId: MACHINE, sessionKey: 's' }))
    expect(malformedRead.isError).toBe(true)
    expect(payload(malformedRead).code).toBe('outcome_unknown')

    const malformedWait = await build(() => ({})).handle(call('scry_session_wait', { machineId: MACHINE, sessionKey: 's' }))
    expect(malformedWait.isError).toBe(true)
    expect(payload(malformedWait).code).toBe('outcome_unknown')

    const coded = await build(async () => {
      throw Object.assign(new Error('not paired'), { code: 'machine_not_paired' })
    }).handle(call('scry_session_list', { machineId: MACHINE }))
    expect(coded.isError).toBe(true)
    expect(payload(coded).code).toBe('machine_not_paired')

    const timeout = await build(async () => {
      throw new Error('timeout')
    }).handle(call('scry_session_wait', { machineId: MACHINE, sessionKey: 's' }))
    expect(timeout.isError).toBe(true)
    expect(payload(timeout).code).toBe('timeout')

    const generic = await build(async () => {
      throw new Error('transport closed')
    }).handle(call('scry_session_interrupt', { machineId: MACHINE, sessionKey: 's' }))
    expect(generic.isError).toBe(true)
    expect(payload(generic).code).toBe('fleet_error')
  })
})
