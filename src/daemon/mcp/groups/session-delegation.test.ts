import { describe, expect, it, vi } from 'vitest'
import type { AgentCallerIdentity, ToolCallContext } from '../tool-group'
import { SESSION_DELEGATION_LIMITS, type SessionDelegateRequest, type SessionDelegateResult } from '../../../shared/session-delegation'
import type { DelegationReadResult, DelegationWaitResult } from '../../../shared/session-delegation-delivery'
import {
  createSessionToolGroup,
  type SessionInterruptReply,
  type SessionListPage,
  type SessionMessageCommands,
  type SessionReadPage,
  type SessionToolSource,
  type SessionWaitState
} from './session'

const CALLER: AgentCallerIdentity = {
  sessionKey: 'sess-a',
  providerSessionKey: 'ps-a',
  providerId: 'pi',
  runId: 'run-a',
  hop: 0,
  grantId: 'grant-1'
}

function source(): SessionToolSource {
  const list: SessionListPage = { sessions: [], nextCursor: null, total: 0 }
  const read: SessionReadPage = {
    session: { sessionKey: 'sess-a', title: 'A', provider: 'pi', profile: null, cwd: '/w', activeRunId: 'run-a', status: 'running' },
    items: [],
    nextSeq: null,
    hasMore: false
  }
  const state: SessionWaitState = {
    sessionKey: 'sess-a',
    runId: 'run-a',
    state: 'running',
    lifecycle: 'dispatched',
    seq: 5,
    activeRunId: 'run-a',
    pendingQuestions: 0
  }
  return {
    listSessions: () => list,
    readSession: () => read,
    readItem: () => undefined,
    readState: () => state,
    commitSeq: () => 5,
    waitForChange: async () => {}
  }
}

const TASK_VIEW = {
  taskId: 'task-1',
  parentRunId: 'run-a',
  parentSessionKey: 'sess-a',
  sessionKey: 'sess-b',
  title: '任务一',
  status: 'completed' as const,
  activeRunIds: [],
  waitingFor: 'none' as const,
  backgroundActive: 0
}

function commands(overrides: Partial<SessionMessageCommands> = {}): SessionMessageCommands {
  return {
    send: vi.fn(async () => ({ status: 'accepted' as const, runId: 'run-t', messageId: 'm1', delivery: 'queued' as const, hop: 1, grantId: 'grant-1', seq: 1 })),
    interrupt: vi.fn(async (): Promise<SessionInterruptReply> => ({
      status: 'accepted',
      result: { runId: 'task-1', status: 'interrupt_requested', seq: 9 }
    })),
    readTask: vi.fn(async (): Promise<DelegationReadResult> => ({
      task: TASK_VIEW,
      result: {
        runId: 'task-1',
        version: 7,
        outcome: 'completed',
        text: 'finished',
        textTruncated: false,
        nextTextOffset: null,
        delivery: { state: 'confirmed' }
      },
      confirmed: true
    })),
    waitTask: vi.fn(async (): Promise<DelegationWaitResult> => ({
      task: TASK_VIEW,
      timedOut: true,
      next: 'async',
      wakeRunId: 'wake-1'
    })),
    ...overrides
  }
}

function call(tool: string, args: unknown, overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return { caller: CALLER, group: 'session', tool, args, seq: 1, ...overrides }
}

function payload(result: { content: readonly { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>
}

describe('session group task selectors', () => {
  it.each(['scry_session_read', 'scry_session_wait', 'scry_session_interrupt'])(
    'rejects mixed targets for %s before consuming local task state or contacting a paired machine',
    async (tool) => {
      const cmd = commands()
      const fleetPortForCaller = vi.fn()
      const group = createSessionToolGroup({ source: source(), commands: cmd, fleetPortForCaller })
      for (const selector of [
        { machineId: 'mac-2' },
        { sessionKey: 'sess-b' },
        { sessionKey: 'sess-b', machineId: 'mac-2' }
      ]) {
        const result = await group.handle(call(tool, { taskId: 'task-1', ...selector }))
        expect(result.isError).toBe(true)
        expect(payload(result).code).toBe('invalid_request')
      }
      expect(fleetPortForCaller).not.toHaveBeenCalled()
      expect(cmd.readTask).not.toHaveBeenCalled()
      expect(cmd.waitTask).not.toHaveBeenCalled()
      expect(cmd.interrupt).not.toHaveBeenCalled()
    }
  )

  it('routes read taskId to the delegation read and confirms the result', async () => {
    const cmd = commands()
    const result = await createSessionToolGroup({ source: source(), commands: cmd }).handle(
      call('scry_session_read', { taskId: 'task-1', maxCharsPerItem: 12, textOffset: 3 })
    )
    expect(cmd.readTask).toHaveBeenCalledWith({ caller: CALLER, taskId: 'task-1', maxCharsPerItem: 12, textOffset: 3 })
    const body = payload(result)
    expect(body).toMatchObject({
      confirmed: true,
      task: TASK_VIEW,
      result: { runId: 'task-1', version: 7, text: 'finished', outcome: 'completed' },
      items: []
    })
  })

  it('forwards the caller signal to task read and returns an error before reading when it is already aborted', async () => {
    const cmd = commands()
    const group = createSessionToolGroup({ source: source(), commands: cmd })
    const signal = new AbortController().signal
    await group.handle(call('scry_session_read', { taskId: 'task-1' }, { signal }))
    expect(cmd.readTask).toHaveBeenCalledWith({ caller: CALLER, taskId: 'task-1', maxCharsPerItem: 2000, signal })

    const aborted = new AbortController()
    aborted.abort()
    const result = await group.handle(call('scry_session_read', { taskId: 'task-1' }, { signal: aborted.signal }))
    expect(result.isError).toBe(true)
    expect(payload(result)).toMatchObject({ code: 'invalid_request' })
    expect(cmd.readTask).toHaveBeenCalledTimes(1)
  })

  it('pages a truncated task result with taskId and textOffset without minting a session itemId', async () => {
    const readTask = vi.fn()
      .mockResolvedValueOnce({
        task: TASK_VIEW,
        result: {
          runId: 'task-1',
          version: 7,
          outcome: 'completed',
          text: 'finished',
          textTruncated: true,
          nextTextOffset: 4,
          delivery: { state: 'confirmed' }
        },
        confirmed: true
      })
      .mockResolvedValueOnce({
        task: TASK_VIEW,
        result: {
          runId: 'task-1',
          version: 7,
          outcome: 'completed',
          text: 'shed',
          textTruncated: false,
          nextTextOffset: null,
          delivery: { state: 'confirmed' }
        },
        confirmed: true,
        alreadyConfirmed: true
      })
    const cmd = commands({ readTask })
    const group = createSessionToolGroup({ source: source(), commands: cmd })
    const first = await group.handle(call('scry_session_read', { taskId: 'task-1', maxCharsPerItem: 4 }))
    const body = payload(first)
    expect(body).toMatchObject({ hasMore: true, result: { text: 'finished', nextTextOffset: 4 } })
    // A delegation result version is not a session snapshot seq: never advertise an itemId/seq that
    // scry_session_read would resolve against a (possibly different) item of the child session.
    expect(body.items).toEqual([])
    expect(body.nextSeq).toBeNull()

    const second = await group.handle(
      call('scry_session_read', { taskId: 'task-1', maxCharsPerItem: 4, textOffset: 4 })
    )
    expect(readTask).toHaveBeenLastCalledWith({ caller: CALLER, taskId: 'task-1', maxCharsPerItem: 4, textOffset: 4 })
    expect(payload(second)).toMatchObject({
      hasMore: false,
      alreadyConfirmed: true,
      result: { text: 'shed', nextTextOffset: null }
    })
  })

  it('keeps sessionKey and taskId exclusive and rejects session-only paging on a task read', async () => {
    const cmd = commands()
    const group = createSessionToolGroup({ source: source(), commands: cmd })
    const both = await group.handle(call('scry_session_read', { sessionKey: 'sess-b', taskId: 'task-1' }))
    expect(both.isError).toBe(true)
    const paging = await group.handle(call('scry_session_read', { taskId: 'task-1', view: 'activity' }))
    expect(paging.isError).toBe(true)
    expect(cmd.readTask).not.toHaveBeenCalled()
  })

  it('routes wait and interrupt taskId to task-scoped delegation commands', async () => {
    const cmd = commands()
    const group = createSessionToolGroup({ source: source(), commands: cmd })
    const waited = await group.handle(call('scry_session_wait', { taskId: 'task-1', timeoutMs: 25 }))
    expect(cmd.waitTask).toHaveBeenCalledWith({ caller: CALLER, taskId: 'task-1', timeoutMs: 25 })
    expect(payload(waited)).toMatchObject({ timedOut: true, next: 'async', wakeRunId: 'wake-1' })

    const stopped = await group.handle(call('scry_session_interrupt', { taskId: 'task-1' }))
    expect(cmd.interrupt).toHaveBeenCalledWith({ caller: CALLER, taskId: 'task-1', scope: 'run' })
    expect(payload(stopped)).toMatchObject({ runId: 'task-1', status: 'interrupt_requested', seq: 9 })
  })

  it('reports orchestration_unavailable when task read or wait commands are not wired', async () => {
    const group = createSessionToolGroup({
      source: source(),
      commands: commands({ readTask: undefined, waitTask: undefined })
    })
    const read = await group.handle(call('scry_session_read', { taskId: 'task-1' }))
    expect(read.isError).toBe(true)
    expect(payload(read)).toMatchObject({ code: 'orchestration_unavailable' })
    const wait = await group.handle(call('scry_session_wait', { taskId: 'task-1', timeoutMs: 25 }))
    expect(wait.isError).toBe(true)
    expect(payload(wait)).toMatchObject({ code: 'orchestration_unavailable' })
  })

  it('accepts a delegate clientRequestId up to the shared delegation limit', async () => {
    const clientRequestId = 'r'.repeat(SESSION_DELEGATION_LIMITS.clientRequestIdChars)
    const delegate = vi.fn(async (): Promise<SessionDelegateResult> => ({
      status: 'accepted',
      taskId: 'task-9',
      parentRunId: 'run-a',
      sessionKey: 'sess-b',
      runId: 'run-child',
      stage: 'accepted',
      target: {
        providerId: 'codex',
        agentProfileId: null,
        runtimeProvider: null,
        permissionMode: 'full_access',
        cwd: '/w',
        workspaceKey: 'wk'
      },
      clientRequestId,
      seq: 1
    }))
    const group = createSessionToolGroup({ source: source(), commands: commands({ delegate }) })
    const accepted = await group.handle(call('scry_session_delegate', { clientRequestId, task: 'do it' }))
    expect(accepted.isError).toBeUndefined()
    expect(delegate).toHaveBeenCalledWith({ caller: CALLER, request: { clientRequestId, task: 'do it' } })
    expect(payload(accepted)).toMatchObject({ status: 'accepted', taskId: 'task-9' })

    const tooLong = await group.handle(
      call('scry_session_delegate', {
        clientRequestId: 'r'.repeat(SESSION_DELEGATION_LIMITS.clientRequestIdChars + 1),
        task: 'do it'
      })
    )
    expect(payload(tooLong).code).toBe('invalid_request')
    expect(delegate).toHaveBeenCalledTimes(1)
  })

  it('refuses an already-aborted delegate call before invoking the command, while forwarding a live signal', async () => {
    const delegate = vi.fn(async (input: { caller: AgentCallerIdentity; request: SessionDelegateRequest; signal?: AbortSignal }): Promise<SessionDelegateResult> => ({
      status: 'accepted',
      taskId: 'task-9',
      parentRunId: 'run-a',
      sessionKey: 'sess-b',
      runId: 'run-child',
      stage: 'accepted',
      target: {
        providerId: 'codex',
        agentProfileId: null,
        runtimeProvider: null,
        permissionMode: 'full_access',
        cwd: '/w',
        workspaceKey: 'wk'
      },
      clientRequestId: input.request.clientRequestId,
      seq: 1
    }))
    const group = createSessionToolGroup({ source: source(), commands: commands({ delegate }) })
    const aborted = new AbortController()
    aborted.abort()
    const refused = await group.handle(
      call('scry_session_delegate', { clientRequestId: 'aborted', task: 'do it' }, { signal: aborted.signal })
    )
    expect(refused.isError).toBe(true)
    expect(payload(refused)).toMatchObject({ code: 'invalid_request' })
    expect(delegate).not.toHaveBeenCalled()

    const live = new AbortController()
    const accepted = await group.handle(
      call('scry_session_delegate', { clientRequestId: 'live', task: 'do it' }, { signal: live.signal })
    )
    expect(accepted.isError).toBeUndefined()
    expect(delegate).toHaveBeenCalledTimes(1)
    expect(delegate).toHaveBeenCalledWith({
      caller: CALLER,
      request: { clientRequestId: 'live', task: 'do it' },
      signal: live.signal
    })
  })
})

describe('scry_session_delegate shared limits', () => {
  function acceptingDelegate() {
    return vi.fn(async (input: { caller: AgentCallerIdentity; request: SessionDelegateRequest }): Promise<SessionDelegateResult> => ({
      status: 'accepted',
      taskId: 'task-9',
      parentRunId: 'run-a',
      sessionKey: 'sess-b',
      runId: 'run-child',
      stage: 'accepted',
      target: {
        providerId: 'codex',
        agentProfileId: null,
        runtimeProvider: null,
        permissionMode: 'full_access',
        cwd: '/w',
        workspaceKey: 'wk'
      },
      clientRequestId: input.request.clientRequestId,
      seq: 1
    }))
  }

  const limits = SESSION_DELEGATION_LIMITS

  it('accepts a delegate request at each shared limit and rejects one character over', async () => {
    const delegate = acceptingDelegate()
    const group = createSessionToolGroup({ source: source(), commands: commands({ delegate }) })
    const atLimit = {
      clientRequestId: 'req-1',
      task: 't'.repeat(limits.taskBytes),
      title: 'h'.repeat(limits.titleChars),
      agentProfileId: 'a'.repeat(limits.profileChars),
      effort: 'e'.repeat(limits.effortChars),
      model: { id: 'm'.repeat(limits.modelIdChars), providerId: 'u'.repeat(limits.modelIdChars) }
    }
    const accepted = await group.handle(call('scry_session_delegate', atLimit))
    expect(accepted.isError).toBeUndefined()
    expect(delegate).toHaveBeenCalledWith({ caller: CALLER, request: atLimit })

    const over = [
      { ...atLimit, title: 'h'.repeat(limits.titleChars + 1) },
      { ...atLimit, agentProfileId: 'a'.repeat(limits.profileChars + 1) },
      { ...atLimit, effort: 'e'.repeat(limits.effortChars + 1) },
      { ...atLimit, model: { ...atLimit.model, id: 'm'.repeat(limits.modelIdChars + 1) } },
      { ...atLimit, model: { ...atLimit.model, providerId: 'u'.repeat(limits.modelIdChars + 1) } }
    ]
    for (const args of over) {
      const rejected = await group.handle(call('scry_session_delegate', args))
      expect(payload(rejected).code).toBe('invalid_request')
    }
    expect(delegate).toHaveBeenCalledTimes(1)
  })

  it('rejects a task over taskBytes characters or over taskBytes UTF-8 bytes', async () => {
    const delegate = acceptingDelegate()
    const group = createSessionToolGroup({ source: source(), commands: commands({ delegate }) })
    const tooManyChars = await group.handle(call('scry_session_delegate', {
      clientRequestId: 'req-1', task: 't'.repeat(limits.taskBytes + 1)
    }))
    expect(payload(tooManyChars).code).toBe('invalid_request')
    const multibyte = '任'.repeat(Math.floor(limits.taskBytes / 3) + 1)
    expect(multibyte.length).toBeLessThanOrEqual(limits.taskBytes)
    const tooManyBytes = await group.handle(call('scry_session_delegate', { clientRequestId: 'req-1', task: multibyte }))
    expect(payload(tooManyBytes).code).toBe('invalid_request')
    expect(delegate).not.toHaveBeenCalled()
  })
})
