import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { createAppSessionStore } from '../main/app-store'
import { upsertTraceArchiveTurn } from '../main/transcript-archive'
import { createCatalogScanWork } from './orchestration-catalog-scan'
import { createOrchestrationCatalogAccess } from './orchestration-catalog-access'
import { countProjected, ownedArchive } from './orchestration-v5-downgrade'

it('does not create a profile-less Pi session from an archive with multiple owners or a migrated Rotom owner', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'scry-catalog-pi-owners-'))
  const userDataDir = join(cwd, 'data')
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const bind = (sessionKey: string, provider: 'pi' | 'rotom', profile: string, nativeSessionId: string) => {
      const payload = {
        sessionKey, conversationId: sessionKey, provider, profile, cwd,
        catalog: { nativeSessionId, projectCwd: cwd, preview: null, runtimeProvider: 'pi_rpc' as const }
      }
      expect(sink.execute({
        type: 'session.discover', commandId: `bind-${sessionKey}-${provider}`, actor: 'system', scope: 'system', at: 1,
        payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }
    bind('pi-1', 'pi', 'pi:default', 'shared')
    bind('pi-2', 'pi', 'pi:rotom', 'shared')
    bind('migrated', 'pi', 'pi:rotom', 'legacy')
    bind('migrated', 'rotom', 'rotom:default', 'legacy')
    for (const [providerId, sessionId] of [
      ['pi', 'shared'], ['pi', 'legacy'], ['pi', 'unbound'], ['rotom', 'external']
    ] as const) {
      expect(upsertTraceArchiveTurn({
        cwd, sessionId, providerId, runtimeProvider: 'pi_rpc', userDataDir,
        turn: { runId: `run-${sessionId}`, userText: 'Archived turn', items: [], done: true }
      })).toBe(true)
    }
    const discovered: Array<string | undefined | null> = []
    const work = createCatalogScanWork({
      sink, homeDir: join(cwd, 'home'), userDataDir, workspaces: () => [cwd], isActive: () => false,
      onDiscovered: (session) => discovered.push(session.catalog?.nativeSessionId),
      log: (message) => { throw new Error(message) }
    })
    await work.scanCatalog()
    await work.scanCatalog()
    expect(discovered).toEqual(['unbound'])
    expect(countProjected(sink, 'shared')).toBe(2)
    expect(countProjected(sink, 'legacy')).toBe(1)
    expect(countProjected(sink, 'unbound')).toBe(1)
    expect(countProjected(sink, 'external')).toBe(0)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(cwd, { recursive: true, force: true })
  }
})

// A transcript whose owner row exists in the App's catalog but never reached the projection: the scan
// must adopt it instead of publishing a second session for the same native id.
it('follows an existing profile-owned session instead of publishing a second one for the same transcript', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scry-daemon-catalog-scan-owned-'))
  const { cwd, userDataDir, homeDir, sessionId } = ownedArchive(root, '0b6f1d34-9c2a-4f57-8e10-5a7c3d2b9e44')
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    const access = createOrchestrationCatalogAccess(() => sink)
    const store = createAppSessionStore(userDataDir, access.beforeMirrorWrite)
    store.record({
      providerId: 'claude', agentProfileId: 'work', runtimeProvider: 'claude_sdk',
      cwd, externalSessionId: sessionId, prompt: '已归属'
    })
    const owned = store.load()
    expect(countProjected(sink, sessionId)).toBe(1)
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanCatalog()
    // One app row and one projected session: the sidebar used to show this transcript twice.
    expect(store.load()).toEqual(owned)
    expect(countProjected(sink, sessionId)).toBe(1)
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})

it('keeps the profile-owned app row when the projection is missing and the scan republishes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scry-daemon-catalog-scan-rebuild-'))
  const { cwd, userDataDir, homeDir, sessionId } = ownedArchive(root, 'c4e8b7a1-5d92-4c6f-b0a3-1f2e4d6c8b90')
  const sink = EventSink.open({ userDataDir, fullfsync: false })
  try {
    // No mirror write: the catalog file kept a row the orchestration projection never saw.
    const store = createAppSessionStore(userDataDir)
    store.record({
      providerId: 'claude', agentProfileId: 'work', runtimeProvider: 'claude_sdk',
      cwd, externalSessionId: sessionId, prompt: '已归属'
    })
    const owned = store.load()
    const work = createCatalogScanWork({
      sink, homeDir, userDataDir, workspaces: () => [cwd],
      isActive: () => false, log: (message) => { throw new Error(message) }
    })
    await work.scanCatalog()
    expect(sink.listEvents().filter((event) => event.commandId?.startsWith('catalog-scan:'))).not.toHaveLength(0)
    expect(store.load()).toEqual(owned)
    expect(countProjected(sink, sessionId)).toBe(1)
  } finally {
    sink.close()
    rmSync(root, { recursive: true, force: true })
  }
})
