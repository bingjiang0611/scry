import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { correctHandoffSynced, readHandoffSynced } from '../host-runtime/orchestration/provider-session-records'
import type { CheckpointGit } from './checkpoint-refs'
import { applyRewindDiscard } from './checkpoint-recorder'
import { createCheckpointService } from './checkpoint-service'
import { correctSessionHandoffCursor } from './handoff-cursor'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const cwd = '/w'
const fakeGit: CheckpointGit = {
  writeTree: async () => 'tree',
  updateRef: async () => {},
  readRef: async () => 'tree',
  deleteRef: async () => {},
  restoreTree: async () => {}
}

function open(): { sink: EventSink; userData: string } {
  const userData = mkdtempSync(join(tmpdir(), 'scry-folded-cursor-'))
  dirs.push(userData)
  return { sink: EventSink.open({ userDataDir: userData }), userData }
}

function command(type: string, commandId: string, payload: Record<string, unknown>, at = 10) {
  return {
    type, commandId, actor: 'system', scope: 'system', at, payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never
}

function setupFoldedConversation(
  sink: EventSink,
  input: {
    conversation: string
    provider: string
    profile: string | null
    bindingProfile: string
    nativeSessionId: string
  }
): { legacyRun: string; targetRun: string } {
  const { conversation, provider, profile, bindingProfile, nativeSessionId } = input
  sink.execute(command('session.create', `create-${conversation}-${bindingProfile}`, {
    sessionKey: conversation, conversationId: conversation, provider, profile, cwd
  }))
  const legacyRun = `${conversation}-run-1`
  const targetRun = `${conversation}-run-2`
  for (const [runId, ordinal] of [[legacyRun, 1], [targetRun, 2]] as const) {
    sink.execute(command('run.submit', `submit-${runId}`, {
      runId, sessionKey: conversation, ordinal, provider, profile, cwd,
      promptPreview: runId, claimMode: 'immediate', dispatchImmediately: true
    }))
    for (const step of ['admitted', 'dispatched', 'settled'] as const) {
      sink.execute(command('run.effect_result', `${step}-${runId}`, { runId, step }))
    }
  }
  sink.execute(command('run.checkpoint', `checkpoint-${targetRun}`, {
    runId: targetRun, ref: `refs/scry/checkpoints/${targetRun}`, tree: 'tree', cwd
  }))
  // The shape older builds left behind: the binding row still names the run key, while the
  // conversation row owns the turn and has no catalog of its own.
  sink.handle.db.prepare(
    `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, is_current, created_at)
     VALUES (?, ?, ?, ?, ?, 1, ?)`
  ).run(provider, bindingProfile, cwd, nativeSessionId, legacyRun, 1)
  return { legacyRun, targetRun }
}

function rollingBack(sink: EventSink): ReturnType<typeof createCheckpointService> {
  return createCheckpointService({
    sink: () => sink,
    git: fakeGit,
    isManagedWorktree: () => true,
    withRollbackGuard: (_cwd, run) => run(),
    now: () => 50
  })
}

function rewinding(sink: EventSink): ReturnType<typeof createCheckpointService> {
  return createCheckpointService({
    rewindNative: async (runId) => {
      const decided = applyRewindDiscard(sink, { runId, at: 50 })
      return decided.status === 'rewound'
        ? { status: 'rewound' as const, discardedFrom: sink.getTurnByRunId(runId)?.ordinal ?? 0 }
        : { status: 'failed' as const, reason: decided.reason }
    },
    sink: () => sink,
    git: fakeGit,
    isManagedWorktree: () => true,
    now: () => 50
  })
}

describe('F: checkpoint and rewind cursor correction resolves a folded legacy binding', () => {
  it.each(['unknown', 'provider', 'profile', 'native session'] as const)(
    'does not advance the retained cursor over a turn with different delivery evidence (%s)', mismatch => {
      const { sink } = open()
      try {
        const binding = { provider: 'codex', profile: '', nativeSessionId: 'kept', cwd }
        const sessionKey = 'conversation'
        setupFoldedConversation(sink, { conversation: sessionKey, ...binding, bindingProfile: '' })
        const runId = 'other'
        expect(sink.execute(command('run.submit', 'other-submit', {
          runId, sessionKey, cwd, provider: mismatch === 'provider' ? 'qoder' : binding.provider,
          profile: mismatch === 'profile' ? 'other-profile' : '', claimMode: 'immediate'
        })).kind).toBe('accepted')
        expect(sink.execute(command('run.effect_result', 'dispatch-other', { runId, step: 'admitted_and_dispatched' })).kind)
          .toBe('accepted')
        if (mismatch === 'native session') {
          expect(sink.execute(command('run.effect_result', 'bind-other', {
            runId, step: 'session_bound', nativeSessionId: 'other-native'
          })).kind).toBe('accepted')
        }
        expect(sink.execute(command('run.effect_result', 'settle-other', {
          runId, step: 'settled', delivery: mismatch === 'unknown' ? 'unknown' : 'accepted'
        })).kind).toBe('accepted')
        expect(sink.getTurnByRunId(runId)?.ordinal).toBe(3)
        correctHandoffSynced(sink.handle.db, { ...binding, sessionKey, syncedThroughOrdinal: 4 })
        correctSessionHandoffCursor(sink, sessionKey, { discardFromOrdinal: 4 })
        expect(readHandoffSynced(sink.handle.db, binding)).toBe(2)
      } finally { sink.close() }
    }
  )

  it('moves the cursor back after a file rollback and keeps it after restart', async () => {
    const { sink, userData } = open()
    try {
      const { provider, profile, nativeSessionId } = { provider: 'codex', profile: '', nativeSessionId: 'native-folded-codex' }
      const { targetRun } = setupFoldedConversation(sink, {
        conversation: 'conversation-folded', provider, profile, bindingProfile: '', nativeSessionId
      })
      correctHandoffSynced(sink.handle.db, {
        provider, profile, cwd, nativeSessionId, sessionKey: 'conversation-folded', syncedThroughOrdinal: 2, at: 1
      })
      expect(readHandoffSynced(sink.handle.db, { provider, profile, cwd, nativeSessionId })).toBe(2)

      const restored = await rollingBack(sink).rollback({ runId: targetRun })
      expect(restored).toMatchObject({ status: 'restored' })
      expect(sink.getRun(targetRun)?.lifecycle).toBe('rolled_back')
      expect(readHandoffSynced(sink.handle.db, { provider, profile, cwd, nativeSessionId })).toBe(1)

      sink.close()
      const reopened = EventSink.open({ userDataDir: userData })
      try {
        expect(readHandoffSynced(reopened.handle.db, { provider, profile, cwd, nativeSessionId })).toBe(1)
        expect(reopened.verifyReplayConsistency()).toEqual({ matches: true })
      } finally {
        reopened.close()
      }
    } finally {
      if (sink.handle.db.open) sink.close()
    }
  })

  it('moves the cursor back after a native rewind on a different Provider and Profile', async () => {
    let { sink } = open()
    try {
      const provider = 'rotom'
      const bindingProfile = 'rotom:default'
      const nativeSessionId = 'native-folded-rotom'
      const { targetRun } = setupFoldedConversation(sink, {
        conversation: 'conversation-rotom', provider, profile: null, bindingProfile, nativeSessionId
      })
      correctHandoffSynced(sink.handle.db, {
        provider, profile: bindingProfile, cwd, nativeSessionId,
        sessionKey: 'conversation-rotom', syncedThroughOrdinal: 2, at: 1
      })
      expect(readHandoffSynced(sink.handle.db, { provider, profile: bindingProfile, cwd, nativeSessionId })).toBe(2)

      const rewound = await rewinding(sink).rewind({ runId: targetRun })
      expect(rewound).toEqual({ status: 'rewound', discardedFrom: 2 })
      expect(readHandoffSynced(sink.handle.db, { provider, profile: bindingProfile, cwd, nativeSessionId })).toBe(1)

      sink.close()
      sink = EventSink.open({ userDataDir: dirs.at(-1)! })
      expect(readHandoffSynced(sink.handle.db, { provider, profile: bindingProfile, cwd, nativeSessionId })).toBe(1)
    } finally {
      if (sink.handle.db.open) sink.close()
    }
  })

  it('corrects a folded legacy Rotom alias without touching another conversation cursor', async () => {
    const { sink } = open()
    try {
      const provider = 'pi'
      const profile = 'pi:rotom'
      const nativeSessionId = 'native-folded-legacy-rotom'
      const { targetRun } = setupFoldedConversation(sink, {
        conversation: 'conversation-legacy-rotom', provider, profile, bindingProfile: profile, nativeSessionId
      })
      sink.handle.db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, is_current, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`
      ).run('rotom', 'rotom:default', cwd, 'native-other', 'conversation-other', 1)
      sink.handle.db.prepare(
        `INSERT INTO orch_handoff_cursor
           (provider, profile, cwd, native_session_id, session_key, synced_through_ordinal, updated_at)
         VALUES (?, ?, ?, ?, ?, 2, 1)`
      ).run(provider, profile, cwd, nativeSessionId, 'conversation-legacy-rotom-run-1')
      sink.handle.db.prepare(
        `INSERT INTO orch_handoff_cursor
           (provider, profile, cwd, native_session_id, session_key, synced_through_ordinal, updated_at)
         VALUES (?, ?, ?, ?, ?, 2, 1)`
      ).run('rotom', 'rotom:default', cwd, 'native-other', 'conversation-other')

      await expect(rollingBack(sink).rollback({ runId: targetRun })).resolves.toMatchObject({ status: 'restored' })
      expect(readHandoffSynced(sink.handle.db, { provider, profile, cwd, nativeSessionId })).toBe(1)
      expect(readHandoffSynced(sink.handle.db, {
        provider: 'rotom', profile: 'rotom:default', cwd, nativeSessionId: 'native-other'
      })).toBe(2)
    } finally {
      sink.close()
    }
  })

  it('does not guess when a conversation folds two legacy bindings, and leaves exact non-folded rows alone', async () => {
    const { sink } = open()
    try {
      const provider = 'codex'
      const nativeSessionId = 'native-folded-ambiguous'
      const { legacyRun, targetRun } = setupFoldedConversation(sink, {
        conversation: 'conversation-ambiguous', provider, profile: '', bindingProfile: '', nativeSessionId
      })
      sink.handle.db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, is_current, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`
      ).run(provider, '', cwd, 'native-folded-second', legacyRun, 1)
      correctHandoffSynced(sink.handle.db, {
        provider, profile: '', cwd, nativeSessionId, sessionKey: 'conversation-ambiguous', syncedThroughOrdinal: 2, at: 1
      })
      expect(readHandoffSynced(sink.handle.db, { provider, profile: '', cwd, nativeSessionId })).toBe(2)

      await expect(rollingBack(sink).rollback({ runId: targetRun })).resolves.toMatchObject({ status: 'restored' })
      expect(readHandoffSynced(sink.handle.db, { provider, profile: '', cwd, nativeSessionId })).toBe(2)

      // Non-folded: an exact binding on the conversation still answers directly.
      const direct = 'conversation-direct'
      sink.execute(command('session.create', `create-${direct}`, {
        sessionKey: direct, conversationId: direct, provider, profile: '', cwd
      }))
      const directRun = `${direct}-run-1`
      sink.execute(command('run.submit', `submit-${directRun}`, {
        runId: directRun, sessionKey: direct, ordinal: 1, provider, profile: '', cwd,
        promptPreview: directRun, claimMode: 'immediate', dispatchImmediately: true
      }))
      for (const step of ['admitted', 'dispatched', 'settled'] as const) {
        sink.execute(command('run.effect_result', `${step}-${directRun}`, { runId: directRun, step }))
      }
      sink.handle.db.prepare(
        `INSERT INTO orch_binding (provider, profile, cwd, native_id, session_key, is_current, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)`
      ).run(provider, '', cwd, 'native-direct', direct, 1)
      correctHandoffSynced(sink.handle.db, {
        provider, profile: '', cwd, nativeSessionId: 'native-direct', sessionKey: direct, syncedThroughOrdinal: 1, at: 1
      })
      correctSessionHandoffCursor(sink, direct, { discardFromOrdinal: 1, at: 2 })
      expect(readHandoffSynced(sink.handle.db, {
        provider, profile: '', cwd, nativeSessionId: 'native-direct'
      })).toBeNull()
      expect(readHandoffSynced(sink.handle.db, { provider, profile: '', cwd, nativeSessionId })).toBe(2)
    } finally {
      sink.close()
    }
  })
})
