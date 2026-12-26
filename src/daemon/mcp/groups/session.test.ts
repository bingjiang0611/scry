import { describe, expect, it, vi } from 'vitest'
import type { SessionMessageRequest, SessionMessageResult } from '../../../shared/session-messaging'
import type { AgentCallerIdentity, ToolCallContext } from '../tool-group'
import {
  SESSION_READ_PAGE_CHARS,
  SESSION_WAIT_MAX_TIMEOUT_MS,
  createSessionToolGroup,
  parseItemId,
  sessionItemId,
  sliceItemText,
  type SessionInterruptReply,
  type SessionListPage,
  type SessionMessageCommands,
  type SessionReadItemRow,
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

function item(seq: number, text: string, overrides: Partial<SessionReadItemRow> = {}): SessionReadItemRow {
  return {
    sessionKey: 'sess-b',
    seq,
    ordinal: seq,
    author: 'agent',
    origin: 'agent',
    delivery: 'accepted',
    outcome: null,
    text,
    ...overrides
  }
}

function summary(sessionKey = 'sess-b') {
  return {
    sessionKey,
    title: 'B 会话',
    provider: 'codex',
    profile: null,
    cwd: '/w',
    activeRunId: null,
    status: 'idle'
  }
}

type Mocks = Record<string, ReturnType<typeof vi.fn>>
type FakeSource = SessionToolSource & Mocks

function source(overrides: Partial<SessionToolSource> = {}): FakeSource {
  const list: SessionListPage = {
    sessions: [
      {
        sessionKey: 'sess-b',
        title: 'B',
        provider: 'codex',
        profile: null,
        cwd: '/w',
        activeRunId: null,
        lastRunOutcome: null,
        pendingQuestions: 0,
        revSeq: 5
      }
    ],
    nextCursor: null,
    total: 1
  }
  return {
    listSessions: vi.fn(() => list),
    readSession: vi.fn((): SessionReadPage => ({ session: summary(), items: [], nextSeq: null, hasMore: false })),
    readItem: vi.fn(() => undefined),
    readState: vi.fn((): SessionWaitState => ({
      sessionKey: 'sess-b',
      runId: 'run-b',
      state: 'running',
      lifecycle: 'dispatched',
      seq: 5,
      activeRunId: 'run-b',
      pendingQuestions: 0
    })),
    commitSeq: vi.fn(() => 5),
    waitForChange: vi.fn(async () => {}),
    ...overrides
  } as FakeSource
}

function commands(overrides: Partial<SessionMessageCommands> = {}): SessionMessageCommands & Mocks {
  const send = vi.fn(async (): Promise<SessionMessageResult> => ({
    status: 'accepted',
    runId: 'run-b2',
    messageId: 'msg-1',
    delivery: 'queued',
    hop: 1,
    grantId: 'grant-1',
    seq: 9
  }))
  const interrupt = vi.fn(async (): Promise<SessionInterruptReply> => ({
    status: 'accepted',
    result: { runId: 'run-b', status: 'interrupt_requested', seq: 10 }
  }))
  return { send, interrupt, ...overrides } as SessionMessageCommands & Mocks
}

function group(deps: { source?: SessionToolSource; commands?: SessionMessageCommands; now?: () => number } = {}) {
  return createSessionToolGroup({
    source: deps.source ?? source(),
    commands: deps.commands ?? commands(),
    ...(deps.now ? { now: deps.now } : {})
  })
}

function call(tool: string, args: unknown, overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return { caller: CALLER, group: 'session', tool, args, seq: 5, ...overrides }
}

function payload(result: { content: readonly { text: string }[] }): Record<string, unknown> {
  return JSON.parse(result.content[0]!.text) as Record<string, unknown>
}

describe('scry_session_list', () => {
  it('defaults to the workspace scope and 20 rows', async () => {
    const fake = source()
    const result = await group({ source: fake }).handle(call('scry_session_list', {}))
    expect(fake.listSessions).toHaveBeenCalledWith({
      scope: 'workspace',
      callerSessionKey: 'sess-a',
      status: [],
      limit: 20
    })
    expect(payload(result).total).toBe(1)
  })

  it('passes filters through and pages with the returned cursor', async () => {
    const fake = source()
    await group({ source: fake }).handle(
      call('scry_session_list', {
        scope: 'all',
        provider: 'codex',
        status: ['running'],
        titleContains: 'B',
        cursor: 'c1',
        limit: 5
      })
    )
    expect(fake.listSessions).toHaveBeenCalledWith({
      scope: 'all',
      callerSessionKey: 'sess-a',
      provider: 'codex',
      status: ['running'],
      titleContains: 'B',
      cursor: 'c1',
      limit: 5
    })
  })

  it('rejects a limit above 100 instead of clamping silently', async () => {
    const result = await group().handle(call('scry_session_list', { limit: 101 }))
    expect(result.isError).toBe(true)
    expect(payload(result).code).toBe('invalid_request')
  })

  it('rejects unknown arguments and an unknown scope', async () => {
    const withExtra = await group().handle(call('scry_session_list', { extra: 1 }))
    expect(payload(withExtra).code).toBe('invalid_request')
    const badScope = await group().handle(call('scry_session_list', { scope: 'everything' }))
    expect(payload(badScope).code).toBe('invalid_request')
  })
})

describe('scry_session_read', () => {
  it('reads a page at the default limit and per-item allowance', async () => {
    const fake = source()
    const result = await group({ source: fake }).handle(call('scry_session_read', { sessionKey: 'sess-b' }))
    expect(fake.readSession).toHaveBeenCalledWith({
      callerSessionKey: 'sess-a',
      sessionKey: 'sess-b',
      view: 'turns',
      limit: 20,
      maxCharsPerItem: 2000
    })
    expect(result.isError).toBeUndefined()
  })

  it('rejects limits above 50 and per-item allowances above 8000', async () => {
    const limit = await group().handle(call('scry_session_read', { sessionKey: 'sess-b', limit: 51 }))
    expect(payload(limit).code).toBe('invalid_request')
    const chars = await group().handle(call('scry_session_read', { sessionKey: 'sess-b', maxCharsPerItem: 8001 }))
    expect(payload(chars).code).toBe('invalid_request')
  })

  it('truncates one item and points at the continuation offset, and keeps the page under its budget', async () => {
    const fake = source({
      readSession: vi.fn((): SessionReadPage => ({
        session: summary(),
        items: [item(1, 'a'.repeat(9000)), item(2, 'b'.repeat(9000)), item(3, 'c'.repeat(9000))],
        nextSeq: 3,
        hasMore: false
      }))
    })
    const result = await group({ source: fake }).handle(
      call('scry_session_read', { sessionKey: 'sess-b', maxCharsPerItem: 8000 })
    )
    const items = payload(result).items as {
      itemId: string
      text: string
      textTruncated: boolean
      nextTextOffset: number | null
    }[]
    expect(items[0]!.text).toHaveLength(8000)
    expect(items[0]!.nextTextOffset).toBe(8000)
    expect(items[1]!.text).toHaveLength(8000)
    // 20000-character page budget: the third item only gets the remainder.
    expect(items[2]!.text).toHaveLength(SESSION_READ_PAGE_CHARS - 16_000)
    expect(items[2]!.nextTextOffset).toBe(SESSION_READ_PAGE_CHARS - 16_000)
    expect(items[0]!.itemId).toBe(sessionItemId('sess-b', 1))
  })

  it('continues a truncated item from itemId and textOffset', async () => {
    const fake = source({
      readItem: vi.fn(() => item(1, 'x'.repeat(9000))),
      readSession: vi.fn((): SessionReadPage => ({ session: summary(), items: [], nextSeq: null, hasMore: false }))
    })
    const itemId = sessionItemId('sess-b', 1)
    const result = await group({ source: fake }).handle(
      call('scry_session_read', { sessionKey: 'sess-b', itemId, textOffset: 8000, maxCharsPerItem: 2000 })
    )
    const page = payload(result)
    const items = page.items as { text: string; nextTextOffset: number | null }[]
    expect(fake.readItem).toHaveBeenCalledWith({
      callerSessionKey: 'sess-a',
      sessionKey: 'sess-b',
      itemId,
      limit: 2000
    })
    expect(items[0]!.text).toBe('x'.repeat(1000))
    expect(items[0]!.nextTextOffset).toBeNull()
    expect(page.hasMore).toBe(false)
  })

  it('refuses an itemId minted for another session', async () => {
    const result = await group().handle(
      call('scry_session_read', { sessionKey: 'sess-b', itemId: sessionItemId('sess-c', 1) })
    )
    expect(payload(result).code).toBe('invalid_request')
  })

  it('reports a missing session and refuses both cursors at once', async () => {
    const missing = await group({ source: source({ readSession: vi.fn(() => undefined) }) }).handle(
      call('scry_session_read', { sessionKey: 'sess-x' })
    )
    expect(payload(missing).code).toBe('session_not_found')
    const both = await group().handle(
      call('scry_session_read', { sessionKey: 'sess-b', afterSeq: 1, beforeSeq: 9 })
    )
    expect(payload(both).code).toBe('invalid_request')
  })

  it('passes the activity view through', async () => {
    const fake = source()
    await group({ source: fake }).handle(call('scry_session_read', { sessionKey: 'sess-b', view: 'activity' }))
    expect(fake.readSession).toHaveBeenCalledWith(
      expect.objectContaining({ callerSessionKey: 'sess-a', sessionKey: 'sess-b', view: 'activity' })
    )
  })
})

describe('scry_session_send', () => {
  it('hands the caller identity and request to the orchestration core and reports its answer', async () => {
    const core = commands()
    const result = await group({ commands: core }).handle(
      call('scry_session_send', {
        sessionKey: 'sess-b',
        message: '你好',
        mode: 'queue',
        clientRequestId: 'req-1'
      })
    )
    const request: SessionMessageRequest = { targetSessionKey: 'sess-b', message: '你好', mode: 'queue', clientRequestId: 'req-1' }
    expect(core.send).toHaveBeenCalledWith({ caller: CALLER, request })
    expect(payload(result)).toMatchObject({ status: 'accepted', runId: 'run-b2', delivery: 'queued', hop: 1 })
  })

  it('reports the core’s rejection with its own code, without deciding anything locally', async () => {
    const core = commands({
      send: vi.fn(async (): Promise<SessionMessageResult> => ({
        status: 'rejected',
        code: 'cross_provider_permission_unsupported',
        message: '目标 Provider 只能接受最低权限档'
      }))
    })
    const result = await group({ commands: core }).handle(
      call('scry_session_send', { sessionKey: 'sess-b', message: 'hi', clientRequestId: 'req-2' })
    )
    expect(core.send).toHaveBeenCalledTimes(1)
    expect(result.isError).toBe(true)
    expect(payload(result)).toMatchObject({ code: 'cross_provider_permission_unsupported' })
  })

  it('requires clientRequestId and a known mode', async () => {
    const missing = await group().handle(call('scry_session_send', { sessionKey: 'sess-b', message: 'hi' }))
    expect(payload(missing).code).toBe('invalid_request')
    const mode = await group().handle(
      call('scry_session_send', { sessionKey: 'sess-b', message: 'hi', mode: 'later', clientRequestId: 'r' })
    )
    expect(payload(mode).code).toBe('invalid_request')
  })
})

describe('scry_session_wait', () => {
  it('returns on the subscription edge without polling', async () => {
    let reads = 0
    const fake = source({
      readState: vi.fn(() => {
        reads += 1
        return {
          sessionKey: 'sess-b',
          runId: 'run-b',
          state: reads >= 2 ? 'settled' : 'running',
          lifecycle: reads >= 2 ? 'settled' : 'dispatched',
          seq: reads >= 2 ? 7 : 5,
          activeRunId: reads >= 2 ? null : 'run-b',
          pendingQuestions: 0
        }
      })
    })
    const result = await group({ source: fake }).handle(
      call('scry_session_wait', { sessionKey: 'sess-b', sinceSeq: 5, timeoutMs: 1000 })
    )
    expect(fake.waitForChange).toHaveBeenCalledTimes(1)
    expect(reads).toBe(2)
    expect(payload(result)).toMatchObject({ timedOut: false, next: 'end_turn', seq: 7 })
  })

  it('stops waiting when the request signal aborts instead of re-waiting in a loop', async () => {
    const controller = new AbortController()
    controller.abort()
    const fake = source()
    const result = await group({ source: fake }).handle(
      call('scry_session_wait', { sessionKey: 'sess-b', timeoutMs: 500 }, { signal: controller.signal })
    )
    expect(payload(result)).toMatchObject({ timedOut: false, next: 'call_again' })
    expect(fake.waitForChange).not.toHaveBeenCalled()
  })

  it('reports a timeout as call_again and never scans on a timer', async () => {
    let clock = 0
    const fake = source({ waitForChange: vi.fn(async (ms: number) => { clock += ms }) })
    const result = await group({ source: fake, now: () => clock }).handle(
      call('scry_session_wait', { sessionKey: 'sess-b', timeoutMs: 500 })
    )
    expect(payload(result)).toMatchObject({ timedOut: true, next: 'call_again' })
    expect(fake.waitForChange).toHaveBeenCalledTimes(1)
    expect(fake.readState).toHaveBeenCalledTimes(2)
  })

  it('waits for the named run to settle, not only for any change', async () => {
    let reads = 0
    const fake = source({
      readState: vi.fn(() => {
        reads += 1
        return {
          sessionKey: 'sess-b',
          runId: 'run-b',
          state: reads >= 3 ? 'settled' : 'running',
          lifecycle: reads >= 3 ? 'settled' : 'running',
          seq: reads + 4,
          activeRunId: reads >= 3 ? null : 'run-b',
          pendingQuestions: 0
        }
      })
    })
    const result = await group({ source: fake }).handle(
      call('scry_session_wait', { sessionKey: 'sess-b', runId: 'run-b', sinceSeq: 5, timeoutMs: 5000, until: 'turn_settled' })
    )
    expect(fake.waitForChange).toHaveBeenCalledTimes(2)
    expect(payload(result)).toMatchObject({ timedOut: false, lifecycle: 'settled' })
  })

  it('keeps waiting while the named run is live even after an unrelated change', async () => {
    let clock = 0
    let reads = 0
    const fake = source({
      waitForChange: vi.fn(async (ms: number) => {
        clock += ms
      }),
      readState: vi.fn(() => {
        reads += 1
        // Every read reports a newer seq (an unrelated change), but the named run never settles.
        return {
          sessionKey: 'sess-b',
          runId: 'run-b',
          state: 'running',
          lifecycle: 'running',
          seq: 5 + reads,
          activeRunId: 'run-b',
          pendingQuestions: 0
        }
      })
    })
    const result = await group({ source: fake, now: () => clock }).handle(
      call('scry_session_wait', { sessionKey: 'sess-b', runId: 'run-b', sinceSeq: 5, timeoutMs: 500, until: 'turn_settled' })
    )
    expect(fake.waitForChange).toHaveBeenCalledTimes(1)
    // §7: a timeout is `call_again`, even when an unrelated change moved the version. The named
    // run never settled, so ending the caller's turn here was the wrong answer this test used to pin.
    expect(payload(result)).toMatchObject({ timedOut: true, next: 'call_again' })
  })

  it('returns once the named run is no longer the session’s active run', async () => {
    let reads = 0
    const fake = source({
      readState: vi.fn(() => {
        reads += 1
        return {
          sessionKey: 'sess-b',
          runId: reads >= 2 ? 'run-c' : 'run-b',
          state: reads >= 2 ? 'settled' : 'running',
          lifecycle: reads >= 2 ? 'settled' : 'running',
          seq: reads + 4,
          activeRunId: reads >= 2 ? 'run-c' : 'run-b',
          pendingQuestions: 0
        }
      })
    })
    const result = await group({ source: fake }).handle(
      call('scry_session_wait', { sessionKey: 'sess-b', runId: 'run-b', sinceSeq: 5, timeoutMs: 5000, until: 'turn_settled' })
    )
    expect(fake.waitForChange).toHaveBeenCalledTimes(1)
    expect(payload(result)).toMatchObject({ timedOut: false, runId: 'run-c' })
  })

  it('rejects a budget above the 25s ceiling and an unknown condition', async () => {
    const tooLong = await group().handle(call('scry_session_wait', { sessionKey: 'sess-b', timeoutMs: SESSION_WAIT_MAX_TIMEOUT_MS + 1 }))
    expect(payload(tooLong).code).toBe('invalid_request')
    const until = await group().handle(call('scry_session_wait', { sessionKey: 'sess-b', until: 'forever' }))
    expect(payload(until).code).toBe('invalid_request')
  })

  it('reports a missing session instead of waiting on nothing', async () => {
    const result = await group({ source: source({ readState: vi.fn(() => undefined) }) }).handle(
      call('scry_session_wait', { sessionKey: 'sess-x' })
    )
    expect(payload(result).code).toBe('session_not_found')
  })
})

describe('scry_session_interrupt', () => {
  it('delegates a run interrupt with the caller identity', async () => {
    const core = commands()
    const result = await group({ commands: core }).handle(
      call('scry_session_interrupt', { sessionKey: 'sess-b', runId: 'run-b', reason: '换个方向' })
    )
    expect(core.interrupt).toHaveBeenCalledWith({
      caller: CALLER,
      sessionKey: 'sess-b',
      runId: 'run-b',
      reason: '换个方向',
      scope: 'run'
    })
    expect(payload(result)).toMatchObject({ status: 'interrupt_requested' })
  })

  it('validates a task interrupt compatibility reason without forwarding it', async () => {
    const core = commands()
    const result = await group({ commands: core }).handle(
      call('scry_session_interrupt', { taskId: 'task-1', reason: 'caller secret text' })
    )
    expect(result.isError).toBeUndefined()
    expect(core.interrupt).toHaveBeenCalledWith({ caller: CALLER, taskId: 'task-1', scope: 'run' })
    expect(payload(result)).toMatchObject({ status: 'interrupt_requested' })

    const longCore = commands()
    const long = await group({ commands: longCore }).handle(
      call('scry_session_interrupt', { taskId: 'task-1', reason: 'x'.repeat(501) })
    )
    expect(long.isError).toBe(true)
    expect(payload(long).code).toBe('invalid_request')
    expect(longCore.interrupt).not.toHaveBeenCalled()
  })

  it('passes the session scope through and reports the cancelled runs', async () => {
    const core = commands({
      interrupt: vi.fn(async (): Promise<SessionInterruptReply> => ({
        status: 'accepted',
        result: { runId: null, status: 'cancelled', seq: 12, cancelledRunIds: ['run-1', 'run-2'] }
      }))
    })
    const result = await group({ commands: core }).handle(
      call('scry_session_interrupt', { sessionKey: 'sess-b', scope: 'session' })
    )
    expect(core.interrupt).toHaveBeenCalledWith({ caller: CALLER, sessionKey: 'sess-b', scope: 'session' })
    expect(payload(result).cancelledRunIds).toEqual(['run-1', 'run-2'])
  })

  it('rejects a reason longer than 500 characters and reports core rejections', async () => {
    const long = await group().handle(call('scry_session_interrupt', { sessionKey: 'sess-b', reason: 'x'.repeat(501) }))
    expect(payload(long).code).toBe('invalid_request')
    const rejected = await group({
      commands: commands({
        interrupt: vi.fn(async (): Promise<SessionInterruptReply> => ({
          status: 'rejected',
          code: 'target_not_allowed',
          message: '不允许停止'
        }))
      })
    }).handle(call('scry_session_interrupt', { sessionKey: 'sess-b' }))
    expect(payload(rejected)).toMatchObject({ code: 'target_not_allowed' })
  })
})

describe('text helpers', () => {
  it('never splits a surrogate pair', () => {
    const text = `a${'😀'}b`
    const sliced = sliceItemText(text, 0, 2)
    expect(sliced.text).toBe('a')
    expect(sliced.nextTextOffset).toBe(1)
  })

  it('mints and parses an item id per session', () => {
    expect(parseItemId(sessionItemId('sess-b', 7), 'sess-b')).toBe(7)
    expect(parseItemId(sessionItemId('sess-b', 7), 'sess-a')).toBeUndefined()
    expect(parseItemId('sess-b:abc', 'sess-b')).toBeUndefined()
  })
})
