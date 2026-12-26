import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { transcriptPath } from '../main/transcript-archive'
import { createAppSessionStore } from '../main/app-store'
import { piNativeSessionDirectory } from '../main/pi-native-history'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { createCatalogScanWork } from './orchestration-catalog-scan'
import { createOrchestrationCatalogAccess } from './orchestration-catalog-access'

const fsFailure = vi.hoisted(() => ({
  path: '', error: undefined as (Error & { code?: string }) | undefined, open: false
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    lstat: async (...args: Parameters<typeof actual.lstat>) => {
      if (!fsFailure.open && fsFailure.path && String(args[0]) === fsFailure.path && fsFailure.error) throw fsFailure.error
      return actual.lstat(...args)
    },
    open: async (...args: Parameters<typeof actual.open>) => {
      if (fsFailure.open && fsFailure.path && String(args[0]) === fsFailure.path && fsFailure.error) throw fsFailure.error
      return actual.open(...args)
    }
  }
})

it('follows a session Scry knows and reads only the appended interval when its detail changes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scry-daemon-catalog-scan-'))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  mkdirSync(join(root, '中文项目'))
  const cwd = realpathSync(join(root, '中文项目'))
  const sessionId = '43a699f3-f027-4e92-970e-021772d5d7b8'
  const transcript = transcriptPath(cwd, sessionId, homeDir)
  mkdirSync(dirname(transcript), { recursive: true })
  const line = (text: string) => `${JSON.stringify({ cwd, sessionId, type: 'user', message: { role: 'user', content: text } })}\n`
  const first = line('先写入的消息')
  const next = line('后续消息')
  writeFileSync(transcript, first)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    let active = false
    const createWork = () => createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => active, log: (message) => { throw new Error(message) }
    })
    const access = createOrchestrationCatalogAccess(() => sink)
    const app = createAppSessionStore(userDataDir, access.beforeMirrorWrite)
    const run = { cwd, providerId: 'claude' as const, runId: 'scry-run', runtimeProvider: 'claude_sdk' as const, prompt: '问题' }
    app.recordPending(run)
    app.record({ ...run, externalSessionId: sessionId })
    const base = sink.listEvents().length
    const work = createWork()
    await work.scanCatalog()
    const discovered = sink.listEvents().at(-1)!
    expect(discovered).toMatchObject({ type: 'session.discovered', cwd, payload: { provider: 'claude' } })
    expect(sink.getSession(discovered.sessionKey!)?.catalog?.nativeSessionId).toBe(sessionId)
    expect(discovered.evidence).toEqual([
      `transcript:claude:${sessionId}#bytes=0-${Buffer.byteLength(first)},sha256=${sha256Hex(first)}`
    ])
    await work.scanDetail(discovered.sessionKey!, true)
    expect(sink.listEvents()).toHaveLength(base + 1)
    appendFileSync(transcript, next)
    active = true
    await work.scanDetail(discovered.sessionKey!, false)
    expect(sink.listEvents()).toHaveLength(base + 1)
    active = false
    await work.scanDetail(discovered.sessionKey!, false)
    const end = Buffer.byteLength(first + next)
    expect(sink.listEvents().at(-1)?.evidence).toEqual([
      `transcript:claude:${sessionId}#bytes=${Buffer.byteLength(first)}-${end},sha256=${sha256Hex(next)}`
    ])
    await work.scanDetail(discovered.sessionKey!, false)
    expect(sink.listEvents()).toHaveLength(base + 2)
    // B4: one receipt per session+frontier, and none keyed on a projector revision, so a
    // revision bump cannot spawn an extra permanent receipt.
    const scanReceipts = sink.handle.db
      .prepare("SELECT command_id FROM orch_command WHERE command_id LIKE 'catalog-scan:%' ORDER BY command_id")
      .pluck()
      .all() as string[]
    expect(scanReceipts).toHaveLength(2)
    for (const commandId of scanReceipts) {
      expect(commandId).toBe(`catalog-scan:${discovered.sessionKey}:${commandId.split(':').at(-1)}`)
      expect(commandId.split(':')).toHaveLength(3)
    }
    await work.scanDetail(discovered.sessionKey!, false)
    expect(
      sink.handle.db.prepare("SELECT COUNT(*) FROM orch_command WHERE command_id LIKE 'catalog-scan:%'").pluck().get()
    ).toBe(2)
    const reopened = createWork()
    await reopened.scanCatalog()
    expect(sink.listEvents()).toHaveLength(base + 2)
    const afterRestart = line('重启后的消息')
    appendFileSync(transcript, afterRestart)
    await reopened.scanDetail(discovered.sessionKey!, true)
    expect(sink.listEvents().at(-1)?.evidence).toEqual([
      `transcript:claude:${sessionId}#bytes=${end}-${end + Buffer.byteLength(afterRestart)},sha256=${sha256Hex(afterRestart)}`
    ])
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('withdraws an external-only catalog row even when discovery was not its first event', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scry-catalog-withdraw-order-'))
  const sink = EventSink.open({ userDataDir: join(root, 'userData'), fullfsync: false })
  try {
    const sessionKey = 'external-only-session'
    const created = { sessionKey, provider: 'claude', cwd: '/tmp/workspace' }
    expect(sink.execute({
      type: 'session.create', commandId: 'create-before-scan', actor: 'system', scope: 'system', at: 1,
      payload: created, payloadSha256: sha256Hex(canonicalJson(created))
    }).kind).toBe('accepted')
    const discovered = {
      sessionKey, provider: 'claude', cwd: '/tmp/workspace',
      catalog: { nativeSessionId: '43a699f3-f027-4e92-970e-021772d5d7b8', projectCwd: null, runtimeProvider: null, preview: null }
    }
    expect(sink.execute({
      type: 'session.discover', commandId: 'catalog-scan:external-only:1', actor: 'system', scope: 'system', at: 2,
      payload: discovered, payloadSha256: sha256Hex(canonicalJson(discovered))
    }).kind).toBe('accepted')
    const work = createCatalogScanWork({
      sink, homeDir: join(root, 'home'), userDataDir: join(root, 'userData'), workspaces: () => [],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })

    await work.scanCatalog()
    expect(sink.listEvents().at(-1)).toMatchObject({ type: 'session.withdrawn', sessionKey })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('does not recover a deleted native transcript session whose projection used the provisional run key', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scry-deleted-native-scan-'))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  mkdirSync(join(root, '中文项目'))
  const cwd = realpathSync(join(root, '中文项目'))
  const sessionId = '43a699f3-f027-4e92-970e-021772d5d7b8'
  const transcript = transcriptPath(cwd, sessionId, homeDir)
  mkdirSync(dirname(transcript), { recursive: true })
  writeFileSync(transcript, `${JSON.stringify({ cwd, sessionId, type: 'user', message: { role: 'user', content: '原始内容' } })}\n`)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const access = createOrchestrationCatalogAccess(() => sink)
    const app = createAppSessionStore(userDataDir, access.beforeMirrorWrite)
    const context = { cwd, providerId: 'claude' as const, agentProfileId: 'work' }
    const run = { ...context, runId: 'provisional-key', runtimeProvider: 'claude_sdk' as const, prompt: '问题' }
    app.recordPending(run)
    app.record({ ...run, externalSessionId: sessionId })
    expect(sink.getSession('provisional-key')?.catalog?.nativeSessionId).toBe(sessionId)
    expect(access.deleteNative({ ...context, externalSessionId: sessionId }, new Set()).status).toBe('deleted')
    const tombstone = sink.listEvents().at(-1)
    expect(tombstone).toMatchObject({ type: 'session.deleted', sessionKey: 'provisional-key', cwd })

    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanCatalog()
    expect(sink.listEvents().at(-1)).toEqual(tombstone)
    expect(access.read()).toEqual([])
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('does not list a terminal transcript and withdraws the rows earlier builds listed', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-external-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333']
  for (const id of ids) {
    const path = transcriptPath(cwd, id, homeDir)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify({ cwd, sessionId: id, type: 'user', message: { role: 'user', content: '终端里的会话' } })}\n`)
  }
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const access = createOrchestrationCatalogAccess(() => sink)
    const execute = (type: 'session.discover' | 'session.rename', commandId: string, payload: Record<string, unknown>) =>
      expect(sink.execute({
        type, commandId, actor: 'system', scope: 'system', at: 10,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      } as unknown as Parameters<typeof sink.execute>[0]).kind).toBe('accepted')
    const external = (id: string) => ({
      sessionKey: `native:${id}`, provider: 'claude', cwd,
      catalog: { nativeSessionId: id, projectCwd: null, preview: null, runtimeProvider: 'claude_sdk' }
    })
    execute('session.discover', 'catalog-scan:old-1', external(ids[0]!))
    execute('session.discover', 'catalog-scan:old-2', external(ids[1]!))
    execute('session.rename', 'user-rename', { sessionKey: `native:${ids[1]}`, title: '保留' })
    expect(access.read()?.map((row) => row.externalSessionId).sort()).toEqual([ids[0], ids[1]])

    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanCatalog()
    expect(sink.getSession(`native:${ids[0]}`)).toBeUndefined()
    expect(sink.getSession(`native:${ids[1]}`)?.title).toBe('保留')
    expect(access.read()?.map((row) => row.externalSessionId)).toEqual([ids[1]])
    expect(sink.listEvents().filter((event) => event.type === 'session.withdrawn').map((event) => event.sessionKey))
      .toEqual([`native:${ids[0]}`])
    const discoveredBefore = sink.listEvents().filter((event) => event.type === 'session.discovered' && event.sessionKey !== `native:${ids[1]}`).length
    await work.scanCatalog()
    expect(sink.listEvents().filter((event) => event.type === 'session.discovered' && event.sessionKey !== `native:${ids[1]}`)).toHaveLength(discoveredBefore)
    expect(access.read()?.map((row) => row.externalSessionId)).toEqual([ids[1]])
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('withdraws an old Pi scan row whose catalog mirror stored an empty preview', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-external-pi-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const nativeId = '11111111-1111-4111-8111-111111111111'
  const appId = '22222222-2222-4222-8222-222222222222'
  const sessionKey = `native:${nativeId}`
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const transcript = join(bucket, `terminal_${nativeId}.jsonl`)
  const header = `${JSON.stringify({ type: 'session', version: 3, id: nativeId, cwd })}\n`
  writeFileSync(transcript, header)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const access = createOrchestrationCatalogAccess(() => sink)
    const store = createAppSessionStore(userDataDir, access.beforeMirrorWrite)
    const payload = { sessionKey, provider: 'pi', cwd,
      catalog: { nativeSessionId: nativeId, projectCwd: null, preview: null, runtimeProvider: 'pi_rpc' } } as const
    expect(sink.execute({
      type: 'session.discover', commandId: `catalog-scan:${sessionKey}:0`, actor: 'system', scope: 'system', at: 10,
      payload, payloadSha256: sha256Hex(canonicalJson(payload))
    }).kind).toBe('accepted')
    const context = { providerId: 'pi', runtimeProvider: 'pi_rpc', cwd, prompt: '' } as const
    store.record({ ...context, externalSessionId: nativeId })
    store.record({ ...context, externalSessionId: appId })
    expect(sink.getSession(sessionKey)?.catalog?.preview).toBe('')
    // B3: a catalog row that carries a native id is no longer created under that id, so the row is
    // resolved through its catalog entry instead of assuming the key is the id.
    const secondRow = sink.handle.db
      .prepare("SELECT session_key AS key FROM orch_p_session WHERE json_extract(catalog, '$.nativeSessionId') = ?")
      .get(appId) as { key: string } | undefined
    expect(secondRow).toBeDefined()
    expect(secondRow!.key).not.toBe(appId)
    expect(sink.getSession(secondRow!.key)?.catalog?.preview).toBe('')

    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanCatalog()
    await work.scanCatalog()
    expect(access.read()?.map((row) => row.externalSessionId)).toEqual([appId])
    expect(sink.listEvents().filter((event) => event.type === 'session.withdrawn').map((event) => event.sessionKey))
      .toEqual([sessionKey])
    expect(readFileSync(transcript, 'utf8')).toBe(header)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('follows managed Rotom bindings without importing external Rotom transcripts from the Pi directory', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-external-rotom-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const knownId = '11111111-1111-4111-8111-111111111111'
  const externalId = '22222222-2222-4222-8222-222222222222'
  const writeTranscript = (id: string) => writeFileSync(
    join(bucket, `rotom_${id}.jsonl`),
    `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n${JSON.stringify({
      type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'Rotom 历史' }
    })}\n`
  )
  writeTranscript(knownId)
  writeTranscript(externalId)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const sessionKey = 'conversation-rotom-key'
    const discovered = {
      sessionKey, conversationId: sessionKey, provider: 'rotom', profile: 'rotom:default', cwd,
      catalog: { nativeSessionId: knownId, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }
    expect(sink.execute({
      type: 'session.discover', commandId: 'manage-known-rotom', actor: 'system', scope: 'system', at: 1,
      payload: discovered, payloadSha256: sha256Hex(canonicalJson(discovered))
    }).kind).toBe('accepted')

    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanCatalog()
    const knownEvents = sink.listEvents().filter((event) => event.sessionKey === sessionKey && event.type === 'session.discovered')
    expect(knownEvents.at(-1)?.evidence?.some((entry) => entry.startsWith(`transcript:rotom:${knownId}`))).toBe(true)
    expect(sink.handle.db.prepare(
      "SELECT session_key AS sessionKey, conversation_id AS conversationId FROM orch_p_session WHERE json_extract(catalog, '$.nativeSessionId') = ?"
    ).all(knownId)).toEqual([{ sessionKey, conversationId: sessionKey }])
    // The unbound external Rotom transcript in the same directory is never discovered.
    expect(sink.handle.db.prepare(
      "SELECT session_key FROM orch_p_session WHERE json_extract(catalog, '$.nativeSessionId') = ?"
    ).all(externalId)).toEqual([])
    expect(sink.listEvents().some((event) => event.sessionKey?.includes(externalId))).toBe(false)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('keeps Pi scans on the Pi transcript when a rotom_ transcript shares the session id', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-shared-rotom-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const id = '11111111-1111-4111-8111-111111111111'
  const header = `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n`
  const transcript = (text: string) => `${header}${JSON.stringify({
    type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
    message: { role: 'user', content: text }
  })}\n`
  const piTranscript = transcript('Pi 历史')
  const piPath = join(bucket, `2026-10-01_${id}.jsonl`)
  writeFileSync(piPath, piTranscript)
  writeFileSync(join(bucket, `rotom_${id}.jsonl`), transcript('外部 Rotom 历史'))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const sessionKey = `native:${id}`
    const discovered = {
      sessionKey, provider: 'pi', cwd,
      catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }
    expect(sink.execute({
      type: 'session.discover', commandId: `seed-pi-${sessionKey}`, actor: 'system', scope: 'system', at: 10,
      payload: discovered, payloadSha256: sha256Hex(canonicalJson(discovered))
    }).kind).toBe('accepted')
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanCatalog()
    const latest = sink.listEvents().filter((event) => event.sessionKey === sessionKey && event.type === 'session.discovered').at(-1)
    const expected = `transcript:pi:${id}#bytes=0-${Buffer.byteLength(piTranscript)},sha256=${sha256Hex(piTranscript)}`
    expect(latest?.evidence).toEqual([expected])
    await work.scanDetail(sessionKey, true)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })

    const eventsAfterScan = sink.listEvents().length
    await work.scanDetail(sessionKey, true)
    expect(sink.listEvents()).toHaveLength(eventsAfterScan)
    expect(sink.getSession(sessionKey)?.catalog?.nativeSessionId).toBe(id)
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('does not ingest an external rotom_ transcript into an existing Pi session', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-pi-rotom-only-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const id = '11111111-1111-4111-8111-111111111111'
  writeFileSync(join(bucket, `rotom_${id}.jsonl`), `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n${JSON.stringify({
    type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
    message: { role: 'user', content: '外部 Rotom 历史' }
  })}\n`)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const sessionKey = `native:${id}`
    const discovered = {
      sessionKey, provider: 'pi', cwd,
      catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }
    expect(sink.execute({
      type: 'session.discover', commandId: `seed-pi-${sessionKey}`, actor: 'system', scope: 'system', at: 10,
      payload: discovered, payloadSha256: sha256Hex(canonicalJson(discovered))
    }).kind).toBe('accepted')
    const before = sink.listEvents().length
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanCatalog()
    await work.scanDetail(sessionKey, true)
    expect(sink.listEvents()).toHaveLength(before)
    expect(sink.getSession(sessionKey)?.catalog?.nativeSessionId).toBe(id)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('does not scan a plain Pi conversation row from the native directory', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-conversation-plain-pi-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const id = '11111111-1111-4111-8111-111111111111'
  writeFileSync(join(bucket, `2026-10-01_${id}.jsonl`), `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n${JSON.stringify({
    type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
    message: { role: 'user', content: '普通 Pi 历史' }
  })}\n`)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const sessionKey = 'conversation-plain-pi'
    const discovered = {
      sessionKey, conversationId: sessionKey, provider: 'pi', profile: 'pi:default', cwd,
      catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }
    expect(sink.execute({
      type: 'session.discover', commandId: 'seed-plain-pi-conversation', actor: 'system', scope: 'system', at: 1,
      payload: discovered, payloadSha256: sha256Hex(canonicalJson(discovered))
    }).kind).toBe('accepted')
    const before = sink.listEvents().length
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanDetail(sessionKey, true)
    await work.scanCatalog()
    expect(sink.listEvents()).toHaveLength(before)
    expect(sink.handle.db.prepare(
      "SELECT session_key AS sessionKey, conversation_id AS conversationId FROM orch_p_session WHERE json_extract(catalog, '$.nativeSessionId') = ?"
    ).all(id)).toEqual([{ sessionKey, conversationId: sessionKey }])
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('follows a legacy pi:rotom managed binding on its rotom_ transcript across restart and same-id Pi files', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-legacy-pi-rotom-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const id = '11111111-1111-4111-8111-111111111111'
  const header = `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n`
  const transcript = (text: string) => `${header}${JSON.stringify({
    type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }] }
  })}\n`
  const rotomTranscript = transcript('旧 pi:rotom 历史')
  const piTranscript = transcript('普通 Pi 历史')
  const rotomPath = join(bucket, `rotom_${id}.jsonl`)
  const piPath = join(bucket, `2026-10-01_${id}.jsonl`)
  writeFileSync(rotomPath, rotomTranscript)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const sessionKey = 'conversation-legacy-pi-rotom'
    const discovered = {
      sessionKey, conversationId: sessionKey, provider: 'pi', profile: 'pi:rotom', cwd,
      catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }
    expect(sink.execute({
      type: 'session.discover', commandId: 'manage-legacy-pi-rotom', actor: 'system', scope: 'system', at: 1,
      payload: discovered, payloadSha256: sha256Hex(canonicalJson(discovered))
    }).kind).toBe('accepted')
    const createWork = () => createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    const work = createWork()
    await work.scanCatalog()
    const expected = `transcript:pi:${id}#bytes=0-${Buffer.byteLength(rotomTranscript)},sha256=${sha256Hex(rotomTranscript)}`
    const evidence = () => sink.listEvents().filter((event) => event.sessionKey === sessionKey && event.type === 'session.discovered').at(-1)?.evidence
    expect(evidence()).toEqual([expected])
    expect(sink.handle.db.prepare(
      "SELECT session_key AS sessionKey, conversation_id AS conversationId FROM orch_p_session WHERE json_extract(catalog, '$.nativeSessionId') = ?"
    ).all(id)).toEqual([{ sessionKey, conversationId: sessionKey }])

    writeFileSync(piPath, piTranscript)
    const restarted = createWork()
    await restarted.scanCatalog()
    expect(evidence()).toEqual([expected])

    const appended = JSON.stringify({
      type: 'message', id: 'm2', parentId: 'm1', timestamp: new Date().toISOString(),
      message: { role: 'assistant', content: [{ type: 'text', text: '旧回答' }] }
    }) + '\n'
    appendFileSync(rotomPath, appended)
    await restarted.scanDetail(sessionKey, true)
    expect(evidence()).toEqual([
      `transcript:pi:${id}#bytes=${Buffer.byteLength(rotomTranscript)}-${Buffer.byteLength(rotomTranscript + appended)},sha256=${sha256Hex(appended)}`
    ])
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('follows self-keyed Rotom and legacy pi:rotom bindings on their rotom_ transcripts', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-self-key-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const header = (id: string) => `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n${JSON.stringify({
    type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text: '受管历史' }] }
  })}\n`
  const rotomId = '11111111-1111-4111-8111-111111111111'
  const legacyId = '22222222-2222-4222-8222-222222222222'
  const rotomTranscript = header(rotomId)
  const legacyTranscript = header(legacyId)
  writeFileSync(join(bucket, `rotom_${rotomId}.jsonl`), rotomTranscript)
  writeFileSync(join(bucket, `rotom_${legacyId}.jsonl`), legacyTranscript)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const seed = (payload: Record<string, unknown>, commandId: string) => {
      expect(sink.execute({
        type: 'session.discover', commandId, actor: 'system', scope: 'system', at: 1,
        payload: payload as never, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }
    seed({
      sessionKey: rotomId, conversationId: rotomId, provider: 'rotom', profile: 'rotom:default', cwd,
      catalog: { nativeSessionId: rotomId, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }, 'seed-self-key-rotom')
    seed({
      sessionKey: legacyId, conversationId: legacyId, provider: 'pi', profile: 'pi:rotom', cwd,
      catalog: { nativeSessionId: legacyId, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }, 'seed-self-key-legacy')
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanCatalog()
    const evidence = (sessionKey: string) => sink.listEvents()
      .filter((event) => event.sessionKey === sessionKey && event.type === 'session.discovered').at(-1)?.evidence
    expect(evidence(rotomId)).toEqual([
      `transcript:rotom:${rotomId}#bytes=0-${Buffer.byteLength(rotomTranscript)},sha256=${sha256Hex(rotomTranscript)}`
    ])
    expect(evidence(legacyId)).toEqual([
      `transcript:pi:${legacyId}#bytes=0-${Buffer.byteLength(legacyTranscript)},sha256=${sha256Hex(legacyTranscript)}`
    ])
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('does not treat a self-keyed plain Pi binding as proof to read an external rotom_ transcript', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-self-key-plain-pi-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const id = '11111111-1111-4111-8111-111111111111'
  writeFileSync(join(bucket, `rotom_${id}.jsonl`), `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n`)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const payload = {
      sessionKey: id, provider: 'pi', profile: 'pi:default', cwd,
      catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }
    expect(sink.execute({
      type: 'session.discover', commandId: 'seed-plain-pi-self-key', actor: 'system', scope: 'system', at: 1,
      payload, payloadSha256: sha256Hex(canonicalJson(payload))
    }).kind).toBe('accepted')
    const before = sink.listEvents().length
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanDetail(id, true)
    await work.scanCatalog()
    expect(sink.listEvents()).toHaveLength(before)
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('isolates ambiguous or out-of-root transcripts and keeps scanning other known sessions', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-ambiguous-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const header = (id: string) => `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n`
  const duplicateId = '11111111-1111-4111-8111-111111111111'
  const validId = '22222222-2222-4222-8222-222222222222'
  const escapedId = '33333333-3333-4333-8333-333333333333'
  const duplicateTranscript = header(duplicateId)
  const validTranscript = header(validId)
  writeFileSync(join(bucket, `rotom_${duplicateId}.jsonl`), duplicateTranscript)
  writeFileSync(join(bucket, `rotom_extra_${duplicateId}.jsonl`), duplicateTranscript)
  writeFileSync(join(bucket, `rotom_${validId}.jsonl`), validTranscript)
  const outside = join(root, 'outside.jsonl')
  writeFileSync(outside, header(escapedId))
  symlinkSync(outside, join(bucket, `rotom_${escapedId}.jsonl`))
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const seed = (id: string, key: string) => {
      const payload = {
        sessionKey: key, conversationId: key, provider: 'rotom', profile: 'rotom:default', cwd,
        catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
      }
      expect(sink.execute({
        type: 'session.discover', commandId: `seed-${key}`, actor: 'system', scope: 'system', at: 1,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }
    seed(duplicateId, 'ambiguous-conversation')
    seed(validId, 'valid-conversation')
    seed(escapedId, 'escaped-conversation')
    const logs: string[] = []
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { logs.push(message) }
    })
    await work.scanCatalog()
    const latest = (sessionKey: string) => sink.listEvents()
      .filter((event) => event.sessionKey === sessionKey && event.type === 'session.discovered').at(-1)
    expect(latest('valid-conversation')?.evidence).toEqual([
      `transcript:rotom:${validId}#bytes=0-${Buffer.byteLength(validTranscript)},sha256=${sha256Hex(validTranscript)}`
    ])
    expect(latest('ambiguous-conversation')?.payload).toMatchObject({
      transcript: { status: 'unavailable', omissionReason: 'Pi 原生会话文件身份不唯一' }
    })
    expect(latest('escaped-conversation')?.payload).toMatchObject({
      transcript: { status: 'unavailable', omissionReason: 'Pi 原生会话路径越界或不是普通文件' }
    })
    expect(logs.some((message) => message.includes('不唯一'))).toBe(true)
    expect(logs.some((message) => message.includes('越界'))).toBe(true)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('persists only a safe reason when a transcript path is unreadable, recovers, and keeps healthy sessions progressing', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-unreadable-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const unreadableId = '11111111-1111-4111-8111-111111111111'
  const healthyId = '22222222-2222-4222-8222-222222222222'
  const transcript = (id: string, text: string) => `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n${JSON.stringify({
    type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }] }
  })}\n`
  const unreadableText = transcript(unreadableId, '权限故障')
  const healthyText = transcript(healthyId, '健康会话')
  const unreadablePath = join(bucket, `rotom_${unreadableId}.jsonl`)
  writeFileSync(unreadablePath, unreadableText)
  writeFileSync(join(bucket, `rotom_${healthyId}.jsonl`), healthyText)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const seed = (sessionKey: string, id: string, commandId: string) => {
      const payload = {
        sessionKey, conversationId: sessionKey, provider: 'rotom', profile: 'rotom:default', cwd,
        catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
      }
      expect(sink.execute({
        type: 'session.discover', commandId, actor: 'system', scope: 'system', at: 1,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }
    seed('unreadable-conversation', unreadableId, 'seed-unreadable')
    seed('healthy-conversation', healthyId, 'seed-healthy')
    fsFailure.path = unreadablePath
    fsFailure.error = Object.assign(new Error(`EACCES: permission denied, lstat '${unreadablePath}'`), { code: 'EACCES' })
    try {
      const logs: string[] = []
      const work = createCatalogScanWork({
        sink, homeDir, userDataDir, workspaces: () => [cwd],
        isActive: () => false, log: (message) => { logs.push(message) }
      })
      const latest = (sessionKey: string) => sink.listEvents()
        .filter((event) => event.sessionKey === sessionKey && event.type === 'session.discovered').at(-1)
      await work.scanCatalog()
      expect(latest('unreadable-conversation')?.payload).toMatchObject({
        transcript: { status: 'unavailable', omissionReason: 'EACCES', source: [] }
      })
      expect(JSON.stringify(latest('unreadable-conversation')?.payload.transcript)).not.toContain(bucket)
      expect(logs).toEqual(['daemon.catalog-scan EACCES'])
      expect(logs.join('\n')).not.toContain(root)
      expect(latest('healthy-conversation')?.evidence).toEqual([
        `transcript:rotom:${healthyId}#bytes=0-${Buffer.byteLength(healthyText)},sha256=${sha256Hex(healthyText)}`
      ])
      fsFailure.path = ''
      fsFailure.error = undefined
      await work.scanCatalog()
      expect(latest('unreadable-conversation')?.evidence).toEqual([
        `transcript:rotom:${unreadableId}#bytes=0-${Buffer.byteLength(unreadableText)},sha256=${sha256Hex(unreadableText)}`
      ])
      expect(latest('healthy-conversation')?.evidence).toEqual([
        `transcript:rotom:${healthyId}#bytes=0-${Buffer.byteLength(healthyText)},sha256=${sha256Hex(healthyText)}`
      ])
      expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
      appendFileSync(unreadablePath, transcript(unreadableId, '后续消息').split('\n')[1] + '\n')
      const spy = vi.spyOn(sink, 'runInBatchTransaction').mockImplementationOnce(() => {
        throw Object.assign(new Error(`EACCES: permission denied, open '${unreadablePath}'`), { code: 'EACCES' })
      })
      try {
        await expect(work.scanCatalog()).rejects.toMatchObject({ code: 'EACCES', message: expect.stringContaining(unreadablePath) })
      } finally {
        spy.mockRestore()
      }
    } finally {
      fsFailure.path = ''
      fsFailure.error = undefined
    }
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('does not reuse a previous source reference when a rebound session\'s new source is unavailable and recovers on the new source', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-rebind-stale-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const transcript = (id: string, text: string) => `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n${JSON.stringify({
    type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }] }
  })}\n`
  const oldId = '11111111-1111-4111-8111-111111111111'
  const newId = '22222222-2222-4222-8222-222222222222'
  const oldText = transcript(oldId, '旧来源')
  const newText = transcript(newId, '新来源')
  writeFileSync(join(bucket, `rotom_${oldId}.jsonl`), oldText)
  const newPath = join(bucket, `rotom_${newId}.jsonl`)
  writeFileSync(newPath, newText)
  writeFileSync(join(bucket, `rotom_extra_${newId}.jsonl`), newText)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const sessionKey = 'conversation-rebind-stale'
    const discover = (id: string, commandId: string, at: number) => {
      const payload = {
        sessionKey, conversationId: sessionKey, provider: 'rotom', profile: 'rotom:default', cwd,
        catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
      }
      expect(sink.execute({
        type: 'session.discover', commandId, actor: 'system', scope: 'system', at,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }
    discover(oldId, 'seed-rebind-stale', 1)
    const logs: string[] = []
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { logs.push(message) }
    })
    const latest = () => sink.listEvents()
      .filter((event) => event.sessionKey === sessionKey && event.type === 'session.discovered').at(-1)
    await work.scanCatalog()
    const oldReference = `transcript:rotom:${oldId}#bytes=0-${Buffer.byteLength(oldText)},sha256=${sha256Hex(oldText)}`
    expect(latest()?.evidence).toEqual([oldReference])

    discover(newId, 'rebind-new-id', 2)
    await work.scanDetail(sessionKey, true)
    expect(latest()?.payload).toMatchObject({
      transcript: { status: 'unavailable', omissionReason: 'Pi 原生会话文件身份不唯一', source: [] }
    })
    expect(JSON.stringify(latest()?.payload)).not.toContain(oldReference)
    expect(logs).toEqual(['daemon.catalog-scan Pi 原生会话文件身份不唯一'])

    rmSync(join(bucket, `rotom_extra_${newId}.jsonl`))
    fsFailure.path = newPath
    fsFailure.error = Object.assign(new Error(`EACCES: permission denied, open '${newPath}'`), { code: 'EACCES' })
    fsFailure.open = true
    try {
      await work.scanDetail(sessionKey, true)
      expect(latest()?.payload).toMatchObject({
        transcript: { status: 'unavailable', omissionReason: 'EACCES', source: [] }
      })
      expect(JSON.stringify(latest()?.payload)).not.toContain(oldReference)
      expect(logs).toEqual(['daemon.catalog-scan Pi 原生会话文件身份不唯一', 'daemon.catalog-scan EACCES'])
      expect(logs.join('\n')).not.toContain(root)
    } finally {
      fsFailure.path = ''
      fsFailure.error = undefined
      fsFailure.open = false
    }
    await work.scanDetail(sessionKey, true)
    expect(latest()?.evidence).toEqual([
      `transcript:rotom:${newId}#bytes=0-${Buffer.byteLength(newText)},sha256=${sha256Hex(newText)}`
    ])
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    fsFailure.path = ''
    fsFailure.error = undefined
    fsFailure.open = false
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('rekeys the transcript frontier when a legacy pi:rotom conversation becomes managed Rotom on the same file', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-rotom-migration-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const id = '11111111-1111-4111-8111-111111111111'
  const line = (text: string) => `${JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }] } })}\n`
  const header = `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n`
  const first = line('旧 pi:rotom 历史')
  const second = line('迁到受管 Rotom 后追加')
  const path = join(bucket, `rotom_${id}.jsonl`)
  writeFileSync(path, header + first)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const sessionKey = 'conversation-rotom-migration'
    const discover = (provider: 'pi' | 'rotom', profile: string, commandId: string, at: number) => {
      const payload = {
        sessionKey, conversationId: sessionKey, provider, profile, cwd,
        catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
      }
      expect(sink.execute({
        type: 'session.discover', commandId, actor: 'system', scope: 'system', at,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }
    discover('pi', 'pi:rotom', 'seed-legacy-rotom-migration', 1)
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    const latest = () => sink.listEvents()
      .filter((event) => event.sessionKey === sessionKey && event.type === 'session.discovered').at(-1)
    await work.scanCatalog()
    expect(latest()?.evidence).toEqual([
      `transcript:pi:${id}#bytes=0-${Buffer.byteLength(header + first)},sha256=${sha256Hex(header + first)}`
    ])

    discover('rotom', 'rotom:default', 'migrate-legacy-rotom', 2)
    await work.scanDetail(sessionKey, true)
    expect(latest()?.evidence).toEqual([
      `transcript:rotom:${id}#bytes=0-${Buffer.byteLength(header + first)},sha256=${sha256Hex(header + first)}`
    ])

    appendFileSync(path, second)
    await work.scanDetail(sessionKey, true)
    const appended = `transcript:rotom:${id}#bytes=${Buffer.byteLength(header + first)}-${Buffer.byteLength(header + first + second)},sha256=${sha256Hex(second)}`
    expect(latest()?.evidence).toEqual([appended])

    rmSync(path)
    await work.scanDetail(sessionKey, true)
    expect(latest()?.payload).toMatchObject({
      transcript: { status: 'unavailable', omissionReason: 'source_removed', source: [appended] }
    })

    writeFileSync(path, header + first + second)
    await work.scanDetail(sessionKey, true)
    expect(latest()?.evidence).toEqual([
      `transcript:rotom:${id}#bytes=0-${Buffer.byteLength(header + first + second)},sha256=${sha256Hex(header + first + second)}`
    ])
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('keeps ordinary Pi same-id sessions on their own transcript beside legacy and managed Rotom bindings', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-same-id-pi-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const legacyId = '11111111-1111-4111-8111-111111111111'
  const rotomId = '22222222-2222-4222-8222-222222222222'
  const transcript = (id: string, text: string) => `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n${JSON.stringify({
    type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text }] }
  })}\n`
  const piLegacy = transcript(legacyId, '普通 Pi 与旧 Profile 同号')
  const rotomLegacy = transcript(legacyId, '旧 pi:rotom 历史')
  const piRotom = transcript(rotomId, '普通 Pi 与受管 Rotom 同号')
  const rotomManaged = transcript(rotomId, '受管 Rotom 历史')
  writeFileSync(join(bucket, `2026-10-01_${legacyId}.jsonl`), piLegacy)
  writeFileSync(join(bucket, `rotom_${legacyId}.jsonl`), rotomLegacy)
  writeFileSync(join(bucket, `2026-10-01_${rotomId}.jsonl`), piRotom)
  writeFileSync(join(bucket, `rotom_${rotomId}.jsonl`), rotomManaged)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const seed = (payload: Record<string, unknown>, commandId: string) => {
      expect(sink.execute({
        type: 'session.discover', commandId, actor: 'system', scope: 'system', at: 1,
        payload: payload as never, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }
    seed({
      sessionKey: `native:${legacyId}`, provider: 'pi', cwd,
      catalog: { nativeSessionId: legacyId, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }, 'seed-plain-beside-legacy')
    seed({
      sessionKey: 'conversation-legacy-same-id', conversationId: 'conversation-legacy-same-id',
      provider: 'pi', profile: 'pi:rotom', cwd,
      catalog: { nativeSessionId: legacyId, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }, 'seed-legacy-same-id')
    seed({
      sessionKey: `native:${rotomId}`, provider: 'pi', cwd,
      catalog: { nativeSessionId: rotomId, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }, 'seed-plain-beside-rotom')
    seed({
      sessionKey: 'conversation-rotom-same-id', conversationId: 'conversation-rotom-same-id',
      provider: 'rotom', profile: 'rotom:default', cwd,
      catalog: { nativeSessionId: rotomId, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }, 'seed-rotom-same-id')
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanCatalog()
    const evidence = (sessionKey: string, provider: string, id: string, text: string) =>
      expect(sink.listEvents()
        .filter((event) => event.sessionKey === sessionKey && event.type === 'session.discovered').at(-1)?.evidence)
        .toEqual([`transcript:${provider}:${id}#bytes=0-${Buffer.byteLength(text)},sha256=${sha256Hex(text)}`])
    evidence(`native:${legacyId}`, 'pi', legacyId, piLegacy)
    evidence('conversation-legacy-same-id', 'pi', legacyId, rotomLegacy)
    evidence(`native:${rotomId}`, 'pi', rotomId, piRotom)
    evidence('conversation-rotom-same-id', 'rotom', rotomId, rotomManaged)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('propagates a publish permission failure instead of treating it as a transcript path error', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-publish-eacces-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const id = '11111111-1111-4111-8111-111111111111'
  writeFileSync(join(bucket, `rotom_${id}.jsonl`), `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n`)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const payload = {
      sessionKey: 'conversation-publish-eacces', conversationId: 'conversation-publish-eacces', provider: 'rotom',
      profile: 'rotom:default', cwd,
      catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }
    expect(sink.execute({
      type: 'session.discover', commandId: 'seed-publish-eacces', actor: 'system', scope: 'system', at: 1,
      payload, payloadSha256: sha256Hex(canonicalJson(payload))
    }).kind).toBe('accepted')
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: () => {}
    })
    const spy = vi.spyOn(sink, 'runInBatchTransaction').mockImplementationOnce(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' })
    })
    try {
      await expect(work.scanCatalog()).rejects.toMatchObject({ code: 'EACCES', message: 'permission denied' })
    } finally {
      spy.mockRestore()
    }
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('does not classify a publish failure by a transcript error message', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-publish-message-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const id = '11111111-1111-4111-8111-111111111111'
  writeFileSync(join(bucket, `2026-10-01_${id}.jsonl`),
    `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n${JSON.stringify({
      type: 'message', id: 'm1', parentId: null, timestamp: new Date().toISOString(),
      message: { role: 'user', content: 'Pi 历史' }
    })}\n`)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const payload = {
      sessionKey: `native:${id}`, provider: 'pi', cwd,
      catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }
    expect(sink.execute({
      type: 'session.discover', commandId: 'seed-publish-message', actor: 'system', scope: 'system', at: 1,
      payload, payloadSha256: sha256Hex(canonicalJson(payload))
    }).kind).toBe('accepted')
    sink.handle.db.exec(
      "CREATE TRIGGER reject_scan_discovery BEFORE INSERT ON orch_event WHEN NEW.type = 'session.discovered' BEGIN SELECT RAISE(ABORT, 'Pi 原生会话文件身份不唯一'); END"
    )
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: () => {}
    })
    await expect(work.scanCatalog()).rejects.toThrow('Pi 原生会话文件身份不唯一')
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('does not swallow a global storage failure during catalog scanning', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-scan-storage-failure-')))
  const userDataDir = join(root, 'userData')
  const homeDir = join(root, 'home')
  const cwd = join(root, 'workspace')
  mkdirSync(cwd)
  const bucket = piNativeSessionDirectory(join(homeDir, '.pi', 'agent', 'sessions'), cwd)
  mkdirSync(bucket, { recursive: true })
  const id = '11111111-1111-4111-8111-111111111111'
  writeFileSync(join(bucket, `rotom_${id}.jsonl`), `${JSON.stringify({ type: 'session', version: 3, id, cwd })}\n`)
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const payload = {
      sessionKey: 'conversation-storage', conversationId: 'conversation-storage', provider: 'rotom',
      profile: 'rotom:default', cwd,
      catalog: { nativeSessionId: id, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
    }
    expect(sink.execute({
      type: 'session.discover', commandId: 'seed-storage', actor: 'system', scope: 'system', at: 1,
      payload, payloadSha256: sha256Hex(canonicalJson(payload))
    }).kind).toBe('accepted')
    sink.handle.db.exec(
      "CREATE TRIGGER reject_scan_discovery BEFORE INSERT ON orch_event WHEN NEW.type = 'session.discovered' BEGIN SELECT RAISE(ABORT, 'storage unavailable'); END"
    )
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: () => {}
    })
    await expect(work.scanCatalog()).rejects.toThrow('storage unavailable')
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})
