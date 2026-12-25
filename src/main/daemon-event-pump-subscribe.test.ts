import { describe, expect, it, vi } from 'vitest'
import type { SubscribeReply, SubscribeRequest } from '../shared/orchestration-subscribe'
import { DaemonEventPump } from './daemon-event-pump'
import { runSubscribeLoop } from './daemon-event-pump-subscribe'
import { applyRunHintToRuntime, applySubscribeEventToRuntime, applySubscribeSnapshotToRuntime, awaitSubscribeAdmission, readSubscribeTraceOnce, type SubscribeRuntimeContext } from './daemon-run-subscribe'
import { RunWakes } from './daemon-run-wakes'
import type { RunCursor } from './daemon-run-cursor'

describe('DaemonEventPump subscribe mode (P4-3 protocol §5.2)', () => {
  it('opens and closes the displayed detail without resetting the catalog cursor', async () => {
    const requests: SubscribeRequest[] = []
    const shutdown = new AbortController()
    let focus = new AbortController()
    let sessionKey: string | null = null
    const backoff = vi.fn(async () => undefined)
    const loop = runSubscribeLoop({
      detailFocus: () => ({ sessionKey, signal: focus.signal }),
      signal: shutdown.signal,
      retry: { initialMs: 1, maxMs: 1 },
      waitMs: 1000,
      sleep: backoff,
      send: vi.fn(),
      subscribe: async (req, signal) => {
        requests.push(req)
        if (requests.length === 1) {
          return { hostId: 'h1', logId: 'l1', seq: 9, mode: 'snapshot', snapshot: { activeRuns: { rows: [] } } }
        }
        return await new Promise((_, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
        })
      }
    })
    const changeFocus = (key: string | null) => {
      const prior = focus
      focus = new AbortController()
      sessionKey = key
      prior.abort()
    }
    try {
      await vi.waitFor(() => expect(requests).toHaveLength(2))
      changeFocus('displayed-session')
      await vi.waitFor(() => expect(requests).toHaveLength(3))
      expect(requests[2]).toMatchObject({
        views: ['activeRuns', 'sessions', 'detail'], session: { sessionKey: 'displayed-session' },
        detailWatch: 'open', known: { hostId: 'h1', logId: 'l1', seq: 9 }
      })
      changeFocus(null)
      await vi.waitFor(() => expect(requests).toHaveLength(4))
      expect(requests[3]).toMatchObject({ views: ['activeRuns', 'sessions'], known: { hostId: 'h1', logId: 'l1', seq: 9 } })
      expect(requests[3]).not.toHaveProperty('session')
      expect(backoff).not.toHaveBeenCalled()
    } finally {
      shutdown.abort()
      await loop
    }
  })

  it('binds a new run while the previous run is still reading its final trace', async () => {
    const wakes = new RunWakes()
    let releaseTrace!: () => void
    let releaseFeed!: () => void
    const trace = new Promise<void>((resolve) => { releaseTrace = resolve })
    const end = new Promise<void>((resolve) => { releaseFeed = resolve })
    const send = vi.fn()
    const ctx: SubscribeRuntimeContext = {
      runs: new Map(), wakes, cursorFor: (id) => ctx.runs.get(id), send,
      flushBridge: vi.fn(), scheduleTraceRead: vi.fn((_id, options) => options?.terminal ? trace : Promise.resolve()),
      syncQuestions: async () => {}
    }
    applyRunHintToRuntime(ctx, { kind: 'run', runId: 'old', scryRunId: 'run-old-1', cwd: '/fixture', providerId: 'codex', admitted: true, outputSeq: 0 })
    const terminal = { seq: 1, type: 'run.settled', stream: 'run:old', runId: 'old', sessionKey: 'old-session', at: 100, payload: {} }
    const replies: SubscribeReply[] = [
      { hostId: 'h', logId: 'l', seq: 1, mode: 'events', events: [terminal] },
      { hostId: 'h', logId: 'l', seq: 2, mode: 'events', events: [{ ...terminal, seq: 2 }],
        hints: [{ kind: 'run', runId: 'new', scryRunId: 'run-new-1', admitted: true, outputSeq: 0 }] }
    ]
    const pump = new DaemonEventPump({
      send,
      source: { subscribe: async () => replies.shift() ?? end.then(() => ({ hostId: 'h', logId: 'l', seq: 2, mode: 'idle' as const })) },
      onSubscribeEvent: (event) => applySubscribeEventToRuntime(ctx, event),
      onRunHint: (hint) => applyRunHintToRuntime(ctx, hint)
    })
    pump.start()
    try {
      await vi.waitFor(() => expect(ctx.runs.get('new')).toBeDefined(), { timeout: 500 })
      await expect(awaitSubscribeAdmission({ runId: 'new', cursor: () => ctx.runs.get('new'), wakes, bindBudgetMs: 20, admitBudgetMs: 20 }))
        .resolves.toBe('run-new-1')
      expect(ctx.runs.get('old')?.stopped).toBe(false)
      expect(send).not.toHaveBeenCalledWith('agent:turnDone', expect.anything())
      releaseTrace()
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith('agent:turnDone', expect.objectContaining({ runId: 'run-old-1' })))
      expect(ctx.flushBridge).toHaveBeenCalledTimes(1)
      expect(send.mock.calls.filter(([name]) => name === 'agent:turnDone')).toHaveLength(1)
      expect(send).toHaveBeenCalledWith('sessionMessaging:changed', ['old-session'])
      expect(send).not.toHaveBeenCalledWith('agent:dataUpdated', expect.anything())
    } finally {
      pump.dispose()
      releaseTrace()
      releaseFeed()
    }
  })

  it('notifies the desktop of approval updates without forwarding message content or resetting the cursor', async () => {
    const send = vi.fn()
    const stop = new AbortController()
    const base = { hostId: 'h', logId: 'l' }
    const replies: SubscribeReply[] = [
      { ...base, mode: 'snapshot', seq: 0, snapshot: { activeRuns: { rows: [] } } },
      { ...base, mode: 'events', seq: 1, events: [
        { seq: 1, type: 'session_message.approval', stream: 'session:x', sessionKey: 'x', at: 1, payload: { text: 'private' } }
      ] }
    ]
    await runSubscribeLoop({
      subscribe: async () => {
        const next = replies.shift()
        if (next) return next
        stop.abort()
        return { ...base, mode: 'idle', seq: 1 }
      }, signal: stop.signal, waitMs: 50, retry: { initialMs: 1, maxMs: 10 }, sleep: async () => {}, send
    })
    expect(send.mock.calls).toEqual([['agent:dataUpdated', { kind: 'session_messaging' }]])
  })

  it('drops known cursor and pulls a fresh snapshot on an unknown event type', async () => {
    const requests: SubscribeRequest[] = []
    const replies: SubscribeReply[] = [
      { hostId: 'h1', logId: 'l1', seq: 5, mode: 'snapshot', snapshot: { activeRuns: { rows: [] } } },
      {
        hostId: 'h1',
        logId: 'l1',
        seq: 6,
        mode: 'events',
        events: [{ seq: 6, type: 'task.requested', stream: 'task:1', at: 100, payload: {} }]
      },
      { hostId: 'h1', logId: 'l1', seq: 7, mode: 'snapshot', snapshot: { activeRuns: { rows: [] } } }
    ]
    let idx = 0
    const onSnapshot = vi.fn()
    const onSubscribeEvent = vi.fn()
    const send = vi.fn()

    const pump = new DaemonEventPump({
      source: {
        subscribe: async (req) => {
          requests.push(req)
          const next = replies[idx++]
          if (!next) {
            pump.dispose()
            return { hostId: 'h1', logId: 'l1', seq: 7, mode: 'idle' }
          }
          return next
        }
      },
      send,
      onSnapshot,
      onSubscribeEvent,
      waitMs: 50
    })

    pump.start()
    await vi.waitFor(() => expect(onSnapshot).toHaveBeenCalledTimes(2))
    pump.dispose()

    expect(onSubscribeEvent).not.toHaveBeenCalled()
    expect(requests[0]?.known).toBeUndefined()
    expect(requests[1]?.known).toEqual({ hostId: 'h1', logId: 'l1', seq: 5 })
    expect(requests[2]?.known).toBeUndefined()
    expect(onSnapshot.mock.calls[1]?.[1]).toMatchObject({ isReset: true, logIdChanged: false })
  })

  it('reports logId change and routes hostNotice / terminal / oauth / attention / window hints', async () => {
    const notice = { id: 'n-1', kind: 'device_revoked_via_cli' as const, ts: 1234, deviceId: 'dev-1' }
    const replies: SubscribeReply[] = [
      { hostId: 'h1', logId: 'log-A', seq: 1, mode: 'snapshot', snapshot: { activeRuns: { rows: [] } } },
      {
        hostId: 'h1',
        logId: 'log-B',
        seq: 1,
        mode: 'snapshot',
        snapshot: { activeRuns: { rows: [] } },
        hints: [
          { kind: 'hostNotice', notice },
          { kind: 'terminal' },
          { kind: 'oauth', url: 'https://example.test/oauth' },
          { kind: 'attention', snapshot: { revision: 2, unreadSessionKeys: ['s1'] } },
          { kind: 'window', channel: 'agent:error', payload: { runId: 'r1', message: 'boom' } }
        ]
      }
    ]
    let idx = 0
    const onLogIdChanged = vi.fn()
    const onHostAdmin = vi.fn()
    const onTerminal = vi.fn()
    const onOAuth = vi.fn()
    const onAttention = vi.fn()
    const onWindow = vi.fn()

    const pump = new DaemonEventPump({
      source: {
        subscribe: async () => {
          const next = replies[idx++]
          if (!next) {
            pump.dispose()
            return { hostId: 'h1', logId: 'log-B', seq: 1, mode: 'idle' }
          }
          return next
        }
      },
      send: vi.fn(),
      onLogIdChanged,
      onHostAdmin,
      onTerminal,
      onOAuth,
      onAttention,
      onWindow,
      waitMs: 50
    })

    pump.start()
    await vi.waitFor(() => expect(onWindow).toHaveBeenCalledTimes(1))
    pump.dispose()

    expect(onLogIdChanged).toHaveBeenCalledWith('log-A', 'log-B')
    expect(onHostAdmin).toHaveBeenCalledWith(notice)
    expect(onTerminal).toHaveBeenCalledTimes(1)
    expect(onOAuth).toHaveBeenCalledWith('https://example.test/oauth')
    expect(onAttention).toHaveBeenCalledWith({ revision: 2, unreadSessionKeys: ['s1'] })
    expect(onWindow).toHaveBeenCalledWith('agent:error', { runId: 'r1', message: 'boom' })
  })

  it('readSubscribeTraceOnce preserves cursor.pushed when live trace returns run=null and never re-emits archive result', async () => {
    const resultEvent = { id: 'r1:result', runId: 'r1', kind: 'harness' as const, stage: 'result' as const, ts: '2026-01-01T00:00:00Z' }
    const cursor: RunCursor = {
      runId: 'ledger-1',
      scryRunId: 'r1',
      context: { cwd: '/tmp/ws', providerId: 'codex', externalSessionId: 'sess-1' },
      lifecycle: 'dispatched',
      output: 1,
      pushed: [resultEvent as never],
      pendingQuestions: new Map(),
      answerIds: new Map(),
      resyncRequired: false,
      stopped: false,
      sawText: true
    }
    const apply = vi.fn(() => false)
    const archivedRunTrace = vi.fn(async () => ({
      cwd: '/tmp/ws', providerId: 'codex' as const, externalSessionId: 'sess-1',
      runId: 'r1', userText: 'prompt', done: true, items: [resultEvent]
    }))

    // Non-terminal trailing hint after RunRegistry deleted the run: must NOT wipe cursor.pushed
    await readSubscribeTraceOnce({
      cursor,
      runId: 'ledger-1',
      disposed: false,
      transport: { trace: async () => ({ kind: 'snapshot', run: null }), archivedRunTrace },
      apply,
      flush: vi.fn()
    })
    expect(archivedRunTrace).not.toHaveBeenCalled()
    expect(apply).not.toHaveBeenCalled()
    expect(cursor.pushed).toHaveLength(1)

    // The Provider result can precede archived final evidence. On the terminal read,
    // consult the archive once, then keep the already-delivered result deduplicated.
    await readSubscribeTraceOnce({
      cursor,
      runId: 'ledger-1',
      disposed: false,
      terminal: true,
      transport: { trace: async () => ({ kind: 'snapshot', run: null }), archivedRunTrace },
      apply,
      flush: vi.fn()
    })
    expect(archivedRunTrace).toHaveBeenCalledExactlyOnceWith({ context: cursor.context, runId: 'r1' })
    expect(apply).not.toHaveBeenCalled()
    expect(cursor.pushed).toEqual([resultEvent])
  })

  it('still delivers the hints of a reply whose events include an unknown type', async () => {
    const notice = { id: 'n-u', kind: 'device_approved_via_cli' as const, ts: 1, deviceLabel: 'Phone' }
    const replies: SubscribeReply[] = [
      { hostId: 'h1', logId: 'l1', seq: 5, mode: 'snapshot', snapshot: { activeRuns: { rows: [] } } },
      {
        hostId: 'h1', logId: 'l1', seq: 6, mode: 'events',
        events: [{ seq: 6, type: 'task.requested', stream: 'task:1', at: 100, payload: {} }],
        hints: [{ kind: 'hostNotice', notice }]
      }
    ]
    let idx = 0
    const onHostAdmin = vi.fn()
    const requests: SubscribeRequest[] = []
    const pump = new DaemonEventPump({
      source: {
        subscribe: async (req) => {
          requests.push(req)
          const next = replies[idx++]
          if (!next) { pump.dispose(); return { hostId: 'h1', logId: 'l1', seq: 6, mode: 'idle' } }
          return next
        }
      },
      send: vi.fn(),
      onHostAdmin,
      waitMs: 50
    })
    pump.start()
    await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(3))
    pump.dispose()
    expect(onHostAdmin).toHaveBeenCalledWith(notice)
    expect(requests[2]?.known).toBeUndefined()
    expect(requests[0]?.views).toEqual(['activeRuns', 'sessions'])
  })

  it('probes cursors a snapshot no longer lists and finalizes only those that ended', async () => {
    const cursor = (runId: string): RunCursor => ({
      runId, lifecycle: 'dispatched', output: 0, pushed: [], pendingQuestions: new Map(),
      answerIds: new Map(), resyncRequired: false, stopped: false
    } as unknown as RunCursor)
    const runs = new Map<string, RunCursor>([
      ['gone', cursor('gone')], ['ended', cursor('ended')], ['racing', cursor('racing')], ['listed', cursor('listed')]
    ])
    const probed: string[] = []
    const answers: Record<string, string | null> = { gone: null, ended: 'settled', racing: 'dispatched' }
    const ctx: SubscribeRuntimeContext = {
      runs,
      wakes: { wake: vi.fn() } as unknown as SubscribeRuntimeContext['wakes'],
      cursorFor: (id) => runs.get(id),
      send: vi.fn(),
      flushBridge: vi.fn(),
      scheduleTraceRead: vi.fn(async () => undefined),
      syncQuestions: vi.fn(async () => undefined),
      probeRunState: async (id) => { probed.push(id); return answers[id] ?? null }
    }
    await applySubscribeSnapshotToRuntime(ctx, [{
      runId: 'listed', sessionKey: 's', scope: 'local', origin: 'local', provider: 'codex', profile: null, cwd: '/w',
      promptPreview: null, lifecycle: 'dispatched', stopState: null, outputSeq: 0, intentSeq: 1,
      settledAt: null, recoveredAt: null, outcome: null, revSeq: 1
    } as never])
    expect(probed.sort()).toEqual(['ended', 'gone', 'racing'])
    expect(runs.get('gone')?.stopped).toBe(true)
    expect(runs.get('gone')?.lifecycle).toBe('interrupted')
    expect(runs.get('ended')?.stopped).toBe(true)
    expect(runs.get('ended')?.lifecycle).toBe('settled')
    expect(runs.get('racing')?.stopped).toBe(false)
    expect(runs.get('listed')?.stopped).toBe(false)
  })
})
