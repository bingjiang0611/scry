import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { setup, ssh, statusSnapshot } from './desktop-client-fixtures'
import { DesktopDetailSubscription } from './desktop-client-history'

const row = (sessionKey: string, seq: number) => ({
  sessionKey, cwd: '/workspace', provider: 'codex', profile: null, title: sessionKey, ts: seq,
  pinnedAt: null, archivedAt: null, activeRunId: null, pendingQuestions: 0, lastRunId: null,
  revSeq: seq, catalog: { nativeSessionId: sessionKey, futureField: 'ignored' }, futureField: 12
})

it('marks the desktop and phone target unavailable while the status lane is down despite a live SSH process', async () => {
  let offline = true
  let recovered = false
  let drop!: () => void
  const interrupted = new Promise<void>(resolve => { drop = resolve })
  const fixture = await setup({ subscribeResponse: request => {
    if (!request.known) return statusSnapshot(fixture.host.hostId)
    if (offline) return interrupted.then(() => { throw new Error('desktop_lane_eof') })
    if (recovered) return new Promise(() => {})
    recovered = true
    return statusSnapshot(fixture.host.hostId)
  } })
  try {
    const pending = await fixture.client.pair({ label: 'Mac2', ssh, invitation: fixture.invitation })
    const id = pending.connection.id
    await fixture.client.finishPairing(id)
    await fixture.client.connect(id)
    await fixture.client.catalog(id)
    drop()
    await expect.poll(async () => (await fixture.client.list())[0].state).toBe('disconnected')
    await expect(fixture.client.executionTargets()).resolves.toMatchObject([{ state: 'disconnected' }])
    const attempts = fixture.tunnelCount()
    offline = false
    await expect.poll(async () => (await fixture.client.list())[0].state).toBe('connected')
    await expect(fixture.client.executionTargets()).resolves.toMatchObject([{ state: 'connected' }])
    expect(fixture.tunnelCount()).toBe(attempts)
  } finally {
    await fixture.client.dispose()
    await rm(fixture.directory, { recursive: true, force: true })
  }
})

it('loads the remote catalog through the status lane and keeps the first keyset page cursor', async () => {
  const calls: Record<string, unknown>[] = []
  const fixture = await setup({ subscribe: 1, subscribeResponse: (request) => {
    calls.push(request)
    const base = { hostId: fixture.host.hostId, logId: 'stable-log', seq: 10 }
    if (request.sessionsCursor === 'next') return { subscribe: { ...base, seq: 15, mode: 'snapshot',
      snapshot: { sessions: { rows: [row('two', 5)], total: 3 } } } }
    if (!request.known) return { subscribe: { ...base, mode: 'snapshot', snapshot: {
      sessions: { total: 2, rows: [{ ...row('one', 10), needsDesktopApproval: true }], nextCursor: 'next' }, activeRuns: { rows: [] }
    } } }
    return new Promise(() => {})
  } })
  try {
    const pending = await fixture.client.pair({ label: 'Mac2', ssh, invitation: fixture.invitation })
    const id = pending.connection.id
    await fixture.client.finishPairing(id)
    await fixture.client.connect(id)
    const catalog = await fixture.client.catalog(id)
    expect(catalog.sessions).toMatchObject([
      { sessionId: 'one', externalSessionId: 'one' }, { sessionId: 'two', externalSessionId: 'two' }
    ])
    expect(catalog.sessions[0].needsDesktopApproval).toBe(true)
    expect(catalog.sessions[1].needsDesktopApproval).toBeUndefined()
    await expect.poll(() => calls.length).toBe(3)
    expect(calls[2]?.known).toEqual({ hostId: fixture.host.hostId, logId: 'stable-log', seq: 10 })
    const frames = fixture.tlsRequest.mock.calls.map(([value]) => value.request as Record<string, unknown>)
    expect(frames.some(frame => frame.op === 'sessionsPage' || frame.op === 'liveRuns')).toBe(false)
    expect(frames.find(frame => frame.op === 'catalogSnapshot')).not.toHaveProperty('includeSessions')
  } finally {
    await fixture.client.dispose()
    await rm(fixture.directory, { recursive: true, force: true })
  }
})

it('applies visible deltas and opens a fresh snapshot on an unknown event type', async () => {
  let entered = 0
  const calls: Array<{ request: Record<string, unknown>; reply?: (value: unknown) => void }> = []
  const fixture = await setup({ subscribe: 1, subscribeResponse: (request) => {
    const entry: (typeof calls)[number] = { request }
    calls.push(entry)
    if (request.known) return new Promise((resolve) => { entry.reply = resolve })
    entered++
    return { subscribe: { hostId: fixture.host.hostId, logId: entered === 1 ? 'old-log' : 'new-log',
      seq: entered === 1 ? 5 : 2, mode: 'snapshot', snapshot: {
        sessions: { total: 1, rows: [row(entered === 1 ? 'before' : 'reset', 2)] }, activeRuns: { rows: [] }
      } } }
  } })
  try {
    const pending = await fixture.client.pair({ label: 'Mac2', ssh, invitation: fixture.invitation })
    const id = pending.connection.id
    await fixture.client.finishPairing(id)
    await fixture.client.connect(id)
    expect((await fixture.client.catalog(id)).sessions.map(item => item.sessionId)).toEqual(['before'])
    await expect.poll(() => typeof calls[1]?.reply).toBe('function')
    calls[1]!.reply!({ subscribe: { hostId: fixture.host.hostId, logId: 'old-log', seq: 8, mode: 'events', events: [{
      seq: 7, type: 'session.discovered', stream: 'session:new', at: 7, sessionKey: 'new',
      sessionRow: row('new', 7), payload: { author: { kind: 'future-actor' }, optionalExtra: true }
    }] } })
    await expect.poll(async () => (await fixture.client.catalog(id)).sessions.map(item => item.sessionId)).toEqual(['new', 'before'])
    await expect.poll(() => typeof calls[2]?.reply).toBe('function')
    calls[2]!.reply!({ subscribe: { hostId: fixture.host.hostId, logId: 'old-log', seq: 9, mode: 'events', events: [{
      seq: 9, type: 'session.withdrawn', stream: 'session:new', at: 9, sessionKey: 'new', sessionRow: null, payload: {}
    }] } })
    await expect.poll(async () => (await fixture.client.catalog(id)).sessions.map(item => item.sessionId)).toEqual(['before'])
    await expect.poll(() => typeof calls[3]?.reply).toBe('function')
    calls[3]!.reply!({ subscribe: { hostId: fixture.host.hostId, logId: 'old-log', seq: 10, mode: 'events', events: [{
      seq: 10, type: 'session.future', stream: 'session:new', at: 10, payload: {}
    }] } })
    await expect.poll(() => calls.length).toBe(6)
    expect(calls[4]?.request).not.toHaveProperty('known')
    expect(calls[5]?.request.known).toMatchObject({ logId: 'new-log', seq: 2 })
    expect((await fixture.client.catalog(id)).sessions.map(item => item.sessionId)).toEqual(['reset'])
  } finally {
    await fixture.client.dispose()
    await rm(fixture.directory, { recursive: true, force: true })
  }
})

it('uses subscribed lifecycle and the watched detail page on a capable host', async () => {
  const runId = '94b065ce-62a4-4e78-95ea-fe94ac6862aa'
  const opened = { cwd: '/workspace', providerId: 'codex', externalSessionId: 'one' }
  const calls: Record<string, unknown>[] = []
  const fixture = await setup({ subscribe: 1, subscribeResponse: (request) => {
    calls.push(request)
    if (request.known) return new Promise(() => {})
    const base = { hostId: fixture.host.hostId, logId: 'stable-log', seq: 10, mode: 'snapshot' }
    if ((request.views as string[]).includes('detail')) return { subscribe: { ...base, snapshot: {
      detail: { turns: [], firstPage: { kind: 'remoteHistory', history: {
        source: 'trace_archive', status: 'available', historyScope: 'session',
        turns: [{ userText: '测试正文', items: [] }], hasOlder: false
      } } }
    } } }
    return { subscribe: { ...base, snapshot: {
      sessions: { total: 1, rows: [{ ...row('one', 10), activeRunId: runId }] },
      activeRuns: { rows: [{
        runId, sessionKey: 'one', origin: 'remote', provider: 'codex', profile: null, cwd: '/workspace',
        lifecycle: 'dispatched', traceRunId: runId, intentSeq: 8, revSeq: 10, outputSeq: 3, externalSessionId: 'one'
      }] }
    } } }
  } })
  try {
    const pending = await fixture.client.pair({ label: 'Mac2', ssh, invitation: fixture.invitation })
    const id = pending.connection.id
    await fixture.client.finishPairing(id)
    await fixture.client.connect(id)
    await expect(fixture.client.runStatus(id, runId)).resolves.toMatchObject({
      state: 'dispatched', scryRunId: runId, externalSessionId: 'one', outputSeq: 3
    })
    await expect(fixture.client.liveRun(id, opened)).resolves.toMatchObject({
      runId, origin: 'remote', state: 'running', scryRunId: runId, outputSeq: 3
    })
    await expect(fixture.client.history(id, opened)).resolves.toMatchObject({
      historyScope: 'session', status: 'available', turns: [{ userText: '测试正文' }]
    })
    await expect.poll(() => calls.some(call => (call.views as string[]).includes('detail') && Boolean(call.known))).toBe(true)
    const frames = fixture.tlsRequest.mock.calls.map(([value]) => value.request as Record<string, unknown>)
    expect(frames.some(frame => frame.op === 'watch' || frame.op === 'liveRuns' ||
      (frame.op === 'desktop' && (frame.query as { kind?: string })?.kind === 'history'))).toBe(false)
  } finally {
    await fixture.client.dispose()
    await rm(fixture.directory, { recursive: true, force: true })
  }
})

// D6: the detail view pages by an exclusive turn ordinal, so older turns are read with the cursor
// the host returned instead of re-reading the whole history by offset.
it('reads an older detail page by cursor and returns the next one', async () => {
  const opened = { cwd: '/workspace', providerId: 'codex', externalSessionId: 'one' }
  const calls: Record<string, unknown>[] = []
  const fixture = await setup({ subscribe: 1, subscribeResponse: (request) => {
    calls.push(request)
    if (request.known) return new Promise(() => {})
    const base = { hostId: fixture.host.hostId, logId: 'stable-log', seq: 10, mode: 'snapshot' }
    if ((request.views as string[]).includes('detail')) {
      const older = request.detailCursor === 'd6:4'
      return { subscribe: { ...base, snapshot: {
        detail: {
          turns: [],
          firstPage: { kind: 'remoteHistory', history: {
            source: 'trace_archive', status: 'available', historyScope: 'session', hasOlder: true,
            turns: [{ userText: older ? '旧一轮' : '最新一轮', items: [] }]
          } },
          ...(older ? { nextCursor: 'd6:2' } : { nextCursor: 'd6:4', truncated: false })
        }
      } } }
    }
    return { subscribe: { ...base, snapshot: {
      sessions: { total: 1, rows: [row('one', 10)] },
      activeRuns: { rows: [] }
    } } }
  } })
  try {
    const pending = await fixture.client.pair({ label: 'Mac2', ssh, invitation: fixture.invitation })
    const id = pending.connection.id
    await fixture.client.finishPairing(id)
    await fixture.client.connect(id)
    await fixture.client.catalog(id)
    const latest = await fixture.client.history(id, opened)
    expect(latest).toMatchObject({ turns: [{ userText: '最新一轮' }], detailCursor: 'd6:4' })
    const older = await fixture.client.history(id, opened, undefined, undefined, latest.detailCursor)
    expect(older).toMatchObject({ turns: [{ userText: '旧一轮' }], detailCursor: 'd6:2' })
    expect(calls.some(call => call.detailCursor === 'd6:4')).toBe(true)
  } finally {
    await fixture.client.dispose()
    await rm(fixture.directory, { recursive: true, force: true })
  }
})

it('refreshes the watched detail page when a catalog scan discovers a transcript change', async () => {
  let eventsReplied = false
  let changed = 0
  const page = { kind: 'remoteHistory', history: {
    source: 'trace_archive', status: 'available', historyScope: 'session', hasOlder: false,
    turns: [{ userText: '后台任务结果', items: [] }]
  } }
  const subscription = new DesktopDetailSubscription({
    hostId: 'host-a',
    session: { sessionKey: 'native-one', cwd: '/workspace', providerId: 'pi', externalSessionId: 'native-one' },
    read: async (request) => {
      if (!request.known) return { subscribe: {
        hostId: 'host-a', logId: 'log-a', seq: 1, mode: 'snapshot',
        snapshot: { detail: { turns: [], firstPage: page } }
      } }
      if (!eventsReplied) {
        eventsReplied = true
        return { subscribe: {
          hostId: 'host-a', logId: 'log-a', seq: 2, mode: 'events',
          events: [{ seq: 2, type: 'session.discovered', stream: 'session:native-one', at: 2, sessionKey: 'native-one', payload: {} }]
        } }
      }
      return new Promise(() => {})
    },
    changed: () => { changed += 1 }
  })
  try {
    await subscription.open()
    await expect.poll(() => changed).toBe(1)
  } finally {
    subscription.close()
  }
})

it('refreshes the watched detail page when a transcript is imported', async () => {
  let eventsReplied = false
  let changed = 0
  const page = { kind: 'remoteHistory', history: {
    source: 'trace_archive', status: 'available', historyScope: 'session', hasOlder: false,
    turns: [{ userText: '导入的对话', items: [] }]
  } }
  const subscription = new DesktopDetailSubscription({
    hostId: 'host-a',
    session: { sessionKey: 'native-one', cwd: '/workspace', providerId: 'pi', externalSessionId: 'native-one' },
    read: async (request) => {
      if (!request.known) return { subscribe: {
        hostId: 'host-a', logId: 'log-a', seq: 1, mode: 'snapshot',
        snapshot: { detail: { turns: [], firstPage: page } }
      } }
      if (!eventsReplied) {
        eventsReplied = true
        return { subscribe: {
          hostId: 'host-a', logId: 'log-a', seq: 2, mode: 'events',
          events: [{ seq: 2, type: 'session.imported', stream: 'session:native-one', at: 2, sessionKey: 'native-one', payload: {} }]
        } }
      }
      return new Promise(() => {})
    },
    changed: () => { changed += 1 }
  })
  try {
    await subscription.open()
    await expect.poll(() => changed).toBe(1)
  } finally {
    subscription.close()
  }
})
