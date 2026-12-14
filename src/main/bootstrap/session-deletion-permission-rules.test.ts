import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ContextAdmission } from '../context-admission'
import { SessionPermissionRuleStore } from '../providers/session-permission-rules'
import type { AppSession } from '../app-store'

vi.mock('electron', () => ({ dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) } }))
// Every store behind the destructive phase reports success, so the case is about what the
// lifecycle does with the session's own bookkeeping rather than about store failures.
vi.mock('../db', () => ({
  resolveSessionRunIds: (_scope: unknown, runIds: readonly string[]) => runIds,
  deleteSessionData: async () => {},
  deleteTurnOutboxSessionRows: () => [],
  turnOutboxSessionRunIds: () => []
}))
vi.mock('../session-deletion', () => ({
  deleteOwnedSessionData: async (_runIds: unknown, work: { deleteCatalog: () => unknown }) => {
    await work.deleteCatalog()
    return { ok: true, deleted: [], retained: [], failed: [] }
  }
}))
vi.mock('../transcript-archive', () => ({
  deleteTranscriptCopies: () => {}, traceArchiveRunIds: () => []
}))
vi.mock('../usage-jsonl', () => ({
  deleteUsageSessionRows: () => {}, usageSessionRunIds: () => []
}))
vi.mock('../attachment-store', () => ({
  deleteRunAttachments: () => {}, attachmentSessionRunIds: () => []
}))
vi.mock('../trace-turn-progress', () => ({
  deleteTraceTurnProgressArtifacts: async () => {}, traceProgressSessionRunIds: () => []
}))

const { createSessionLifecycle } = await import('./session-lifecycle')

const cwd = '/workspace'
// Matches the mocked `providerSessionKey` below: provider, cwd, native id, then the profile slot.
const sessionKey = (nativeSessionId: string): string =>
  JSON.stringify(['session', 'codex', cwd, nativeSessionId, null])
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

// A2: a deleted session must not leave its accepted rules behind, or a later session that
// reuses the key inherits a permission the user granted to something else.
const lifecycleFor = (userDataDir: string, row: AppSession) => {
  const unexpected = (): never => { throw new Error('unexpected dependency') }
  return createSessionLifecycle({
    publishDataUpdated: () => {},
    publishDeleteProgress: () => {},
    getRuns: () => ({ unsettledStates: () => [] }) as never,
    appSessionStore: () => ({ load: () => [row], remove: async () => {} }) as never,
    conversationStore: unexpected,
    contextAdmission: new ContextAdmission(),
    getStartupManagedRecovery: async () => {},
    providerContextKey: (...identity: unknown[]) => JSON.stringify(['context', ...identity]),
    providerSessionKey: (...identity: unknown[]) => JSON.stringify(['session', ...identity]),
    deletingSessions: new Set(),
    sessionDiffBaselines: { discard: () => {} } as never,
    sessionBaselineKey: () => 'baseline',
    recordingBlockedSessions: new Set(),
    appUserDataDir: userDataDir,
    requestRunStop: unexpected,
    prepareConversationDeletion: unexpected,
    sideChatCascade: { count: async () => 0, run: unexpected } as never,
    assertLegacyConversationWriteAllowed: async () => {},
    sessionByContext: new Map(),
    adoptingSessionKeys: new Set(),
    dockBadge: { remove: () => {} },
    deleteNativeProjection: async () => {}
  } as unknown as Parameters<typeof createSessionLifecycle>[0])
}

describe('session deletion clears the accepted rules', () => {
  it('removes the rules of the deleted session and keeps its neighbours', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-a2-delete-'))
    roots.push(userDataDir)
    const store = SessionPermissionRuleStore.inUserData(userDataDir)
    await store.record(sessionKey('native-1'), [{ toolName: 'Bash', ruleContent: 'npm test' }])
    await store.record(sessionKey('native-2'), [{ toolName: 'Edit', ruleContent: '/tmp/notes.md' }])
    const row = {
      sessionId: 'app-session', externalSessionId: 'native-1', providerId: 'codex', cwd,
      preview: 'main session', ts: 1
    } as AppSession
    const { deleteOneSession } = lifecycleFor(userDataDir, row)

    const result = await deleteOneSession(
      { providerId: 'codex', cwd, externalSessionId: 'native-1' },
      { confirm: false, notifyFailure: false }
    )

    expect(result.ok).toBe(true)
    expect(store.rules(sessionKey('native-1'))).toEqual([])
    expect(store.rules(sessionKey('native-2'))).toHaveLength(1)
  })

  // A2: the rules are a second cleanup after the session is already gone, so a lock held by another
  // writer must not turn a completed deletion into a reported failure.
  it('still reports the deletion when another writer holds the rule lock', async () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-a2-delete-busy-'))
    roots.push(userDataDir)
    closeSync(openSync(join(userDataDir, 'session-permission-rules.json.lock'), 'wx', 0o600))
    const row = {
      sessionId: 'app-session', externalSessionId: 'native-1', providerId: 'codex', cwd,
      preview: 'main session', ts: 1
    } as AppSession
    const { deleteOneSession } = lifecycleFor(userDataDir, row)
    const result = await deleteOneSession(
      { providerId: 'codex', cwd, externalSessionId: 'native-1' },
      { confirm: false, notifyFailure: false }
    )
    expect(result.ok).toBe(true)
  }, 20_000)
})
