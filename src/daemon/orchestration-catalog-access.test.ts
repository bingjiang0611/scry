import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { createAppSessionStore } from '../main/app-store'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import type { SessionDiscoverPayload } from '../host-runtime/orchestration/orchestrator-commands'
import { createOrchestrationCatalogAccess, readCatalogProjectionRows, withdrawRunSessionShadows } from './orchestration-catalog-access'

it.each(['completed', 'interrupted', 'cancelled', 'failed'] as const)('settlement preserves activity time and publishes one terminal row for %s', outcome => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-terminal-catalog-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
  try {
    const catalog = createOrchestrationCatalogAccess(() => sink)
    const store = createAppSessionStore(userDataDir, catalog.beforeMirrorWrite)
    const run = { providerId: 'codex' as const, runtimeProvider: 'codex_cli' as const,
      cwd: userDataDir, agentProfileId: 'owner', externalSessionId: 'native', runId: 'run', prompt: 'first' }
    store.recordPending(run)
    store.record({ ...run, lastRunOutcome: outcome })
    const published = sink.listEvents().length
    clock.mockReturnValue(2_000)
    store.record(run, 'settlement')
    expect(sink.listEvents()).toHaveLength(published)
    expect(createAppSessionStore(userDataDir).listSessions(userDataDir)).toMatchObject([
      { mtime: 1_000, sessionId: 'native', runId: 'run', lastRunOutcome: outcome }
    ])
    expect(catalog.read()).toMatchObject([{ sessionId: 'native', runId: 'run', lastRunOutcome: outcome }])
    store.record(run)
    expect(store.listSessions(userDataDir)[0].mtime).toBe(2_000)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    clock.mockRestore()
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('promotes the pending catalog row and keeps identical native IDs in separate Profiles', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-projected-catalog-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const catalog = createOrchestrationCatalogAccess(() => sink)
    const store = createAppSessionStore(userDataDir, catalog.beforeMirrorWrite)
    const cwd = '/tmp/中文工作区'
    const common = { providerId: 'codex' as const, runtimeProvider: 'codex_cli' as const, cwd, prompt: '第一条问题' }
    store.recordPending({ ...common, agentProfileId: 'one', runId: 'run-one' })
    expect(catalog.read()).toMatchObject([{ sessionId: 'run-one', externalSessionId: undefined }])
    store.record({ ...common, agentProfileId: 'one', runId: 'run-one', externalSessionId: 'native-id' })
    store.record({ ...common, agentProfileId: 'two', runId: 'run-two', externalSessionId: 'native-id' })
    expect(store.rename({ providerId: 'codex', agentProfileId: 'one', cwd, externalSessionId: 'native-id' }, '新的标题')).toBe(true)
    const rows = catalog.read()!
    expect(rows).toHaveLength(2)
    expect(rows.find((row) => row.agentProfileId === 'one')).toMatchObject({ sessionId: 'native-id', title: '新的标题', runId: 'run-one' })
    expect(rows.find((row) => row.agentProfileId === 'two')).toMatchObject({ sessionId: 'native-id', title: undefined, runId: 'run-two' })
    const sessions = sink.listEvents().filter((event) => event.type === 'session.discovered')
    // B3: the second Profile's row used to be created under the bare native id, so the App and the
    // Provider shared one key namespace. A row that carries a native id now gets an App-owned scoped
    // key; it is resolved later through `catalog.nativeSessionId`, not through the key itself.
    const keys = sessions.map((event) => event.sessionKey)
    expect(keys[0]).toBe('run-one')
    expect(keys[1]).toBe('run-one')
    expect(keys[3]).toBe('run-one')
    expect(keys[2]).not.toBe('native-id')
    expect(keys[2]).toMatch(/^native:[0-9a-f]{64}$/)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('removes an unbound provisional row without erasing its run or creating a user tombstone', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-pending-catalog-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const catalog = createOrchestrationCatalogAccess(() => sink)
    const store = createAppSessionStore(userDataDir, catalog.beforeMirrorWrite)
    const payload = {
      runId: 'rejected-before-binding', sessionKey: null, cwd: '/tmp/中文工作区',
      provider: 'codex', profile: null, claimMode: 'immediate' as const
    }
    expect(sink.execute({
      type: 'run.submit', commandId: 'submit', actor: 'system', scope: 'local', at: 1,
      payload, payloadSha256: sha256Hex(canonicalJson(payload))
    }).kind).toBe('accepted')
    store.recordPending({ providerId: 'codex', runtimeProvider: 'codex_cli', cwd: payload.cwd, runId: payload.runId, prompt: '第一条问题' })
    expect(catalog.read()?.map(row => row.sessionId)).toEqual([payload.runId])
    store.remove({ providerId: 'codex', cwd: payload.cwd, externalSessionId: payload.runId })
    expect(catalog.read()).toEqual([])
    expect(sink.getSession(payload.runId)).toBeUndefined()
    expect(sink.getRun(payload.runId)).toBeDefined()
    expect(sink.listEvents().some(event => event.type === 'session.deleted')).toBe(false)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('keeps resolving a native-id row under its App-owned key and never lends it to another Provider', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-catalog-key-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const catalog = createOrchestrationCatalogAccess(() => sink)
    const store = createAppSessionStore(userDataDir, catalog.beforeMirrorWrite)
    const cwd = '/tmp/key-workspace'
    const shared = 'shared-native-id'
    store.record({ providerId: 'codex', runtimeProvider: 'codex_cli', cwd, agentProfileId: 'one', runId: 'run-a', externalSessionId: shared, prompt: '甲' })
    const created = sink.listEvents().filter((event) => event.type === 'session.discovered')
    expect(created).toHaveLength(1)
    const key = created[0]!.sessionKey!
    expect(key).not.toBe(shared)
    expect(sink.getSession(key)?.catalog?.nativeSessionId).toBe(shared)

    // A later write for the same row must find that session again instead of creating a second one.
    expect(store.rename({ providerId: 'codex', agentProfileId: 'one', cwd, externalSessionId: shared }, '改名')).toBe(true)
    expect(sink.getSession(key)?.title).toBe('改名')
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS n FROM orch_p_session WHERE catalog IS NOT NULL').get()).toEqual({ n: 1 })

    // The same id string under another Provider is a different session: it may not land on that row.
    store.record({ providerId: 'pi', runtimeProvider: 'pi_rpc', cwd, agentProfileId: 'one', runId: 'run-b', externalSessionId: shared, prompt: '乙' })
    const rows = catalog.read()!
    expect(rows).toHaveLength(2)
    expect(rows.map((row) => row.providerId).sort()).toEqual(['codex', 'pi'])
    expect(sink.getSession(key)?.provider).toBe('codex')
    expect(sink.listEvents().filter((event) => event.type === 'session.discovered').length).toBe(3)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('binds a pending row to the session the host projected under the App run id', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-pending-host-session-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const catalog = createOrchestrationCatalogAccess(() => sink)
    const store = createAppSessionStore(userDataDir, catalog.beforeMirrorWrite)
    const cwd = '/tmp/中文工作区'
    const runId = 'remote-run-x2-0'
    // The host mirrors the App run id as its session key when the run is accepted. Its turn
    // events do not name the Provider, so that session exists before the App knows one.
    const discovered = { sessionKey: runId, provider: null, cwd }
    expect(sink.execute({
      type: 'session.discover', commandId: 'host-run-session', actor: 'system', scope: 'system', at: 1,
      payload: discovered, payloadSha256: sha256Hex(canonicalJson(discovered))
    }).kind).toBe('accepted')

    store.recordPending({ providerId: 'codex', runtimeProvider: 'codex_cli', cwd, runId, prompt: '第一条问题' })
    // One conversation is one row: the catalog binds to the run's own session instead of opening
    // a second row under an App-owned scoped key.
    expect(catalog.read()).toMatchObject([{ sessionId: runId, externalSessionId: undefined }])
    expect(store.load()).toMatchObject([{ providerId: 'codex', sessionId: runId, runId }])
    expect(sink.getSession(runId)?.catalog).toMatchObject({ nativeSessionId: null })

    store.record({
      providerId: 'codex', runtimeProvider: 'codex_cli', cwd, runId,
      externalSessionId: 'native-id', prompt: '第一条问题'
    })
    const rows = catalog.read()!
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ sessionId: 'native-id', externalSessionId: 'native-id', runId })
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS n FROM orch_p_session WHERE catalog IS NOT NULL').get()).toEqual({ n: 1 })
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('keeps the App-owned scoped key when the run id already belongs to another session', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-pending-foreign-key-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const catalog = createOrchestrationCatalogAccess(() => sink)
    const store = createAppSessionStore(userDataDir, catalog.beforeMirrorWrite)
    const cwd = '/tmp/foreign-workspace'
    const runId = 'remote-run-foreign-0'
    const discovered = { sessionKey: runId, provider: 'pi', cwd }
    expect(sink.execute({
      type: 'session.discover', commandId: 'foreign-session', actor: 'system', scope: 'system', at: 1,
      payload: discovered, payloadSha256: sha256Hex(canonicalJson(discovered))
    }).kind).toBe('accepted')

    store.recordPending({ providerId: 'codex', runtimeProvider: 'codex_cli', cwd, runId, prompt: '第一条问题' })
    const rows = catalog.read()!
    expect(rows).toHaveLength(1)
    expect(rows[0]!.sessionId).toMatch(/^native:[0-9a-f]{64}$/)
    expect(sink.getSession(runId)?.provider).toBe('pi')
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('keeps one row across archive and delete of a pending session', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-pending-archive-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const catalog = createOrchestrationCatalogAccess(() => sink)
    const store = createAppSessionStore(userDataDir, catalog.beforeMirrorWrite)
    const cwd = '/tmp/归档工作区'
    const first = 'remote-run-archive-0'
    const discovered = { sessionKey: first, provider: null, cwd }
    expect(sink.execute({
      type: 'session.discover', commandId: 'first-session', actor: 'system', scope: 'system', at: 1,
      payload: discovered, payloadSha256: sha256Hex(canonicalJson(discovered))
    }).kind).toBe('accepted')
    store.recordPending({ providerId: 'codex', runtimeProvider: 'codex_cli', cwd, runId: first, prompt: '会归档的问题' })
    expect(catalog.read()).toHaveLength(1)

    store.remove({ providerId: 'codex', cwd, externalSessionId: first })
    expect(catalog.read()).toEqual([])
    expect(sink.getSession(first)).toBeUndefined()

    // A deleted conversation must not come back as an App-owned row when the same workspace starts
    // another one: the new run binds to its own host session, which stays a single row.
    const second = 'remote-run-archive-1'
    const nextDiscovered = { sessionKey: second, provider: null, cwd }
    expect(sink.execute({
      type: 'session.discover', commandId: 'second-session', actor: 'system', scope: 'system', at: 2,
      payload: nextDiscovered, payloadSha256: sha256Hex(canonicalJson(nextDiscovered))
    }).kind).toBe('accepted')
    store.recordPending({ providerId: 'codex', runtimeProvider: 'codex_cli', cwd, runId: second, prompt: '第二条问题' })
    const rows = catalog.read()!
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ sessionId: second, runId: second })
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

function discover(sink: EventSink, commandId: string, payload: SessionDiscoverPayload, at = 1): void {
  expect(sink.execute({
    type: 'session.discover', commandId, actor: 'system', scope: 'system', at,
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  }).kind).toBe('accepted')
}

it('binds a pending row that names a profile to the run session still missing it', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-pending-profile-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const catalog = createOrchestrationCatalogAccess(() => sink)
    const store = createAppSessionStore(userDataDir, catalog.beforeMirrorWrite)
    const cwd = '/tmp/pi-profile-workspace'
    const runId = 'remote-run-pi-0'
    // The run's session exists before the Provider names its native session, so it records neither
    // Provider nor profile yet; the pending catalog row already knows both.
    discover(sink, 'host-run-session', { sessionKey: runId, provider: null, cwd })
    store.recordPending({
      providerId: 'pi', agentProfileId: 'pi:rotom', runtimeProvider: 'pi_rpc', cwd, runId, prompt: 'hello'
    })
    expect(catalog.read()).toMatchObject([{ sessionId: runId, agentProfileId: 'pi:rotom', externalSessionId: undefined }])
    // The host's own discovery and the catalog's registration share the run's key; neither opens a
    // scoped `native:` copy.
    expect([...new Set(sink.listEvents().filter((event) => event.type === 'session.discovered')
      .map((event) => event.sessionKey))]).toEqual([runId])

    store.record({
      providerId: 'pi', agentProfileId: 'pi:rotom', runtimeProvider: 'pi_rpc', cwd, runId,
      externalSessionId: 'native-pi-0', prompt: 'hello'
    })
    const rows = catalog.read()!
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ sessionId: 'native-pi-0', externalSessionId: 'native-pi-0', runId })
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS n FROM orch_p_session WHERE catalog IS NOT NULL').get()).toEqual({ n: 1 })
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('lists one row when an older build left a run session shadow behind', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-run-session-shadow-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const catalog = createOrchestrationCatalogAccess(() => sink)
    const cwd = '/tmp/shadow-workspace'
    const runId = 'remote-run-shadow-0'
    const shadow = 'native:shadow-left-behind'
    const display = { title: null, pinnedAt: null, archivedAt: null, lastRunId: runId, lastRunOutcome: null }
    discover(sink, 'conversation', {
      sessionKey: runId, provider: 'pi', profile: 'pi:rotom', cwd, display,
      catalog: { nativeSessionId: 'native-shadow-id', preview: 'hello', projectCwd: null, runtimeProvider: 'pi_rpc' }
    })
    discover(sink, 'shadow', {
      sessionKey: shadow, provider: 'pi', profile: 'pi:rotom', cwd,
      display: { ...display, title: '改过的标题', pinnedAt: 7 },
      catalog: { nativeSessionId: null, preview: 'hello', projectCwd: null, runtimeProvider: 'pi_rpc' }
    }, 2)

    expect(readCatalogProjectionRows(sink).map((row) => row.sessionKey)).toEqual([runId])
    expect(catalog.read()).toEqual([expect.objectContaining({ sessionId: 'native-shadow-id', title: '改过的标题', pinnedAt: 7 })])
    // Idempotent: the metadata keeps living on the shadow until a repair can move it.
    expect(sink.getSession(shadow)?.title).toBe('改过的标题')
    expect(readCatalogProjectionRows(sink).map((row) => row.sessionKey)).toEqual([runId])
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('withdraws only the run session shadows that carry no user metadata', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-shadow-withdraw-'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const catalog = createOrchestrationCatalogAccess(() => sink)
    const cwd = '/tmp/shadow-withdraw-workspace'
    const runId = 'remote-run-withdraw-0'
    const bare = 'native:bare-shadow'
    const renamed = 'native:renamed-shadow'
    const display = { lastRunId: runId, lastRunOutcome: null, pinnedAt: null, archivedAt: null }
    discover(sink, 'conversation', {
      sessionKey: runId, provider: 'pi', profile: 'pi:rotom', cwd,
      display: { ...display, title: null },
      catalog: { nativeSessionId: 'native-withdraw-id', preview: 'hello', projectCwd: null, runtimeProvider: 'pi_rpc' }
    })
    discover(sink, bare, {
      sessionKey: bare, provider: 'pi', profile: 'pi:rotom', cwd, display: { ...display, title: null },
      catalog: { nativeSessionId: null, preview: 'hello', projectCwd: null, runtimeProvider: 'pi_rpc' }
    }, 2)
    discover(sink, renamed, {
      sessionKey: renamed, provider: 'pi', profile: 'pi:rotom', cwd, display: { ...display, title: '我的标题' },
      catalog: { nativeSessionId: null, preview: 'hello', projectCwd: null, runtimeProvider: 'pi_rpc' }
    }, 3)

    expect(withdrawRunSessionShadows(sink)).toBe(1)
    expect(sink.getSession(bare)).toBeUndefined()
    expect(sink.getSession(renamed)?.title).toBe('我的标题')
    expect(readCatalogProjectionRows(sink).map((row) => row.sessionKey)).toEqual([runId])
    expect(catalog.read()).toEqual([expect.objectContaining({ sessionId: 'native-withdraw-id', title: '我的标题' })])
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})
