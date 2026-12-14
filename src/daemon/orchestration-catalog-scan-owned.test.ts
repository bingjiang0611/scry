import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { createAppSessionStore } from '../main/app-store'
import { createCatalogScanWork } from './orchestration-catalog-scan'
import { createOrchestrationCatalogAccess } from './orchestration-catalog-access'
import { countProjected, ownedArchive } from './orchestration-v5-downgrade'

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
