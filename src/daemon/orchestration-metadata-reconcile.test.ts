import 'reflect-metadata'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { importCatalogEntries } from '../host-runtime/orchestration/legacy-catalog-and-repair'
import { sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { findNativeSession } from '../host-runtime/orchestration/native-session-lookup'
import { createAppSessionStore } from '../main/app-store'
import { createSessionMetadataOps } from '../main/bootstrap/session-lifecycle-metadata'
import { cleanupTempDirs, tempDir } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'
import { reconcileCatalogMetadataFromProjection } from './orchestration-catalog-reconcile'
import { startOrchestrationMaintenance } from './orchestration-maintenance'
import { recordSessionMetadata } from './orchestration-session-metadata'

afterEach(cleanupTempDirs)

const ref = (cwd: string) => ({ providerId: 'codex' as const, cwd, externalSessionId: 'native-1' })

function seedCatalog(userDataDir: string, cwd: string) {
  const store = createAppSessionStore(userDataDir)
  store.record({
    providerId: 'codex', runtimeProvider: 'codex_cli', externalSessionId: 'native-1',
    cwd, prompt: 'before'
  })
  return store
}

function recordRenameThenFailFile(sink: EventSink, userDataDir: string, cwd: string): Promise<boolean> | boolean {
  const store = seedCatalog(userDataDir, cwd)
  const failingStore = {
    ...store,
    rename: vi.fn(() => { throw Object.assign(new Error('catalog disk full'), { code: 'ENOSPC' }) })
  }
  const ops = createSessionMetadataOps({
    appSessionStore: () => failingStore,
    conversationStore: () => ({ assertLegacyWriteAllowed: async () => undefined }) as never,
    getStartupManagedRecovery: async () => undefined,
    providerSessionKey: (providerId, sessionCwd, externalSessionId, agentProfileId) =>
      JSON.stringify([providerId, sessionCwd, externalSessionId, agentProfileId]),
    adoptingSessionKeys: new Set(),
    getRuns: () => ({ activeStates: () => [] }),
    requestRunStop: () => false,
    dockBadge: { remove: () => undefined },
    recordSessionMetadata: (input) => recordSessionMetadata(sink, input, 1_700_000_000_000)
  })
  return ops.renameSession(ref(cwd), 'after failure')
}

it('replays committed metadata to the catalog file on daemon restart and stays idempotent', async () => {
  const root = tempDir()
  const userDataDir = join(root, 'userData')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    await expect(recordRenameThenFailFile(sink, userDataDir, workspace)).rejects.toThrow('catalog disk full')
    expect(createAppSessionStore(userDataDir).load()[0]?.title).toBeUndefined()
    expect(findNativeSession(sink, {
      sessionId: 'native-1', provider: 'codex', profile: null, cwd: workspace
    })?.title).toBe('after failure')
    sink.setMeta('orchestration_on_active', '1')
    sink.setMeta('legacy_catalog_sha256', sha256Hex(readFileSync(join(userDataDir, 'app-sessions.json'))))
  } finally {
    sink.close()
  }

  const daemon = await startTestDaemon({ root })
  try {
    expect(createAppSessionStore(userDataDir).load()[0]?.title).toBe('after failure')
    const before = readFileSync(join(userDataDir, 'app-sessions.json'), 'utf8')
    expect(reconcileCatalogMetadataFromProjection(daemon.host.orchestrationAuthority!.sink, userDataDir)).toEqual({ updated: 0 })
    expect(reconcileCatalogMetadataFromProjection(daemon.host.orchestrationAuthority!.sink, userDataDir)).toEqual({ updated: 0 })
    expect(readFileSync(join(userDataDir, 'app-sessions.json'), 'utf8')).toBe(before)
  } finally {
    await daemon.dispose()
  }
})

it('does not let a catalog re-import revert a recorded rename before the file is repaired', async () => {
  const root = tempDir()
  const userDataDir = join(root, 'userData')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    await expect(recordRenameThenFailFile(sink, userDataDir, workspace)).rejects.toThrow('catalog disk full')
    // The file still lacks the title, so an import that trusted the file would erase the event.
    expect(importCatalogEntries(sink, userDataDir, Date.now()).importedSessions).toBe(1)
    expect(findNativeSession(sink, {
      sessionId: 'native-1', provider: 'codex', profile: null, cwd: workspace
    })?.title).toBe('after failure')

    expect(reconcileCatalogMetadataFromProjection(sink, userDataDir)).toEqual({ updated: 1 })
    expect(createAppSessionStore(userDataDir).load()[0]?.title).toBe('after failure')
  } finally {
    sink.close()
  }
})

it('retries event-to-file metadata reconciliation during maintenance without fencing authority', async () => {
  const root = tempDir()
  const userDataDir = join(root, 'userData')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  const maintenance = startOrchestrationMaintenance({ sink, userDataDir, log: () => undefined })
  try {
    await expect(recordRenameThenFailFile(sink, userDataDir, workspace)).rejects.toThrow('catalog disk full')
    expect(createAppSessionStore(userDataDir).load()[0]?.title).toBeUndefined()

    expect(maintenance.runOnce()).toBeDefined()
    expect(createAppSessionStore(userDataDir).load()[0]?.title).toBe('after failure')
    const before = readFileSync(join(userDataDir, 'app-sessions.json'), 'utf8')
    expect(maintenance.runOnce()).toBeDefined()
    expect(readFileSync(join(userDataDir, 'app-sessions.json'), 'utf8')).toBe(before)
    expect(sink.isWriteIndeterminate()).toBe(false)
  } finally {
    maintenance.stop()
    sink.close()
  }
})

it('keeps a title that only ever lived in the catalog file', async () => {
  const root = tempDir()
  const userDataDir = join(root, 'userData')
  const workspace = join(root, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const store = seedCatalog(userDataDir, workspace)
  store.rename(ref(workspace), 'renamed before this version')
  store.record({ providerId: 'codex', runtimeProvider: 'codex_cli', externalSessionId: 'native-2', cwd: workspace, prompt: 'second' })
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  const discover = (sessionId: string, title: string) => sink.execute({
    type: 'session.discover',
    commandId: `test:derived:${sessionId}`,
    actor: 'system',
    scope: 'system',
    at: Date.now(),
    payload: {
      sessionKey: sessionId, provider: 'codex', profile: null, cwd: workspace,
      catalog: { nativeSessionId: null, projectCwd: null, preview: 'from history', runtimeProvider: null },
      display: { title, pinnedAt: null, archivedAt: null, lastRunId: null, lastRunOutcome: null }
    },
    payloadSha256: `derived:${sessionId}`
  })
  try {
    // Older imports derived a title from Provider history without recording a metadata event.
    discover('native-1', 'derived from history')
    discover('native-2', 'second history')
    sink.execute({
      type: 'session.rename', commandId: 'test:rename-native-2', actor: 'system', scope: 'system',
      at: Date.now(), payload: { sessionKey: 'native-2', title: 'renamed by user' }, payloadSha256: 'rename-native-2'
    })

    expect(reconcileCatalogMetadataFromProjection(sink, userDataDir)).toEqual({ updated: 1 })
    const titles = createAppSessionStore(userDataDir).load().map((row) => row.title)
    expect(titles).toEqual(['renamed before this version', 'renamed by user'])
  } finally {
    sink.close()
  }
})
