import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { readHandoffSynced } from '../host-runtime/orchestration/provider-session-records'
import { terminalHandoffCursor } from './orchestration-run-terminal'
import { planConversationContinuation, type Conversation } from '../shared/conversation'

/**
 * F end to end through the commands the host actually records: a discovered session, a submitted
 * run, the native bind and the terminal write. No row is hand-built, so a cursor that production
 * could never find fails here.
 */
function open() {
  const userData = mkdtempSync(join(tmpdir(), 'scry-f-real-'))
  return { sink: EventSink.open({ userDataDir: userData }), userData }
}

const sha = (seed: string): string => sha256Hex(canonicalJson({ seed }))

function discover(sink: EventSink, sessionKey: string, provider: string, nativeSessionId: string): void {
  const payload = {
    sessionKey, provider, profile: null, cwd: '/tmp/ws',
    catalog: { nativeSessionId, projectCwd: null, preview: 'f', runtimeProvider: null }
  }
  expect(sink.execute({
    type: 'session.discover', commandId: `discover:${sessionKey}`, actor: 'system', scope: 'system',
    at: 1_700_000_000_000, payload, payloadSha256: sha(`discover:${sessionKey}`)
  }).kind).toBe('accepted')
}

function runTurn(sink: EventSink, tag: string, sessionKey: string, provider: string, ordinal: number, at: number, step: 'settled' | 'failed' | 'cancelled' | 'interrupted' = 'settled'): string {
  const runId = `run-${tag}`
  const submit = {
    runId, sessionKey, ordinal, provider, profile: null, cwd: '/tmp/ws',
    claimMode: 'immediate' as const, dispatchImmediately: true
  }
  expect(sink.execute({
    type: 'run.submit', commandId: `submit:${tag}`, actor: 'system', scope: 'system', at,
    payload: submit, payloadSha256: sha(`submit:${tag}`)
  }).kind).toBe('accepted')
  expect(sink.execute({
    type: 'run.effect_result', commandId: `settled:${tag}`, actor: 'system', scope: 'system', at: at + 1,
    payload: { runId, step }, payloadSha256: sha(`settled:${tag}`)
  }).kind).toBe('accepted')
  terminalHandoffCursor({ sink: () => sink })(runId)
  return runId
}

function conversation(turns: number): Conversation {
  const items = Array.from({ length: turns }, (_, index) => ({
    ordinal: index + 1,
    runId: `run-${index + 1}`,
    items: [{ kind: 'message', id: `item-${index + 1}`, role: index % 2 === 0 ? 'user' : 'assistant', text: `第 ${index + 1} 轮` }]
  }))
  return {
    format: 1, id: 'conv', cwd: '/tmp/ws', revision: 1, items: [],
    turns: items,
    bindings: []
  } as unknown as Conversation
}

describe('F: the cursor is written by the real run path', () => {
  it.each(['failed', 'cancelled', 'interrupted'] as const)('does not advance after a %s run', (step) => {
    const { sink, userData } = open()
    try {
      discover(sink, 'sess-qoder', 'qoder', 'native-q')
      runTurn(sink, 'q1', 'sess-qoder', 'qoder', 1, 1_700_000_000_100)
      const runId = runTurn(sink, 'q2', 'sess-qoder', 'qoder', 2, 1_700_000_000_200, step)
      expect(sink.getRun(runId)?.lifecycle).toBe(step)
      expect(readHandoffSynced(sink.handle.db, { provider: 'qoder', cwd: '/tmp/ws', nativeSessionId: 'native-q' })).toBe(1)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
  it('advances on a resume that settles, and a switch to another Provider starts from the whole history', () => {
    const { sink, userData } = open()
    try {
      discover(sink, 'sess-qoder', 'qoder', 'native-q')
      discover(sink, 'sess-codex', 'codex', 'native-c')
      runTurn(sink, 'q1', 'sess-qoder', 'qoder', 1, 1_700_000_000_100)
      runTurn(sink, 'q2', 'sess-qoder', 'qoder', 2, 1_700_000_000_200)
      expect(readHandoffSynced(sink.handle.db, { provider: 'qoder', profile: '', cwd: '/tmp/ws', nativeSessionId: 'native-q' })).toBe(2)
      // The other Provider's session has been given nothing yet: the switch hands over everything.
      expect(readHandoffSynced(sink.handle.db, { provider: 'codex', profile: '', cwd: '/tmp/ws', nativeSessionId: 'native-c' })).toBeNull()

      const plan = planConversationContinuation(conversation(4), { providerId: 'codex', continuationKey: 'k' }, undefined,
        readHandoffSynced(sink.handle.db, { provider: 'codex', profile: '', cwd: '/tmp/ws', nativeSessionId: 'native-c' }))
      if (plan.kind === 'blocked') throw new Error(plan.reason)
      expect(plan.missingItems).toHaveLength(4)

      // Back on the Provider that already has the first two turns: only the delta is handed over.
      const resume = planConversationContinuation(conversation(4), { providerId: 'qoder', continuationKey: 'k' }, undefined,
        readHandoffSynced(sink.handle.db, { provider: 'qoder', profile: '', cwd: '/tmp/ws', nativeSessionId: 'native-q' }))
      if (resume.kind === 'blocked') throw new Error(resume.reason)
      expect(resume.missingItems.map((item) => (item as { id?: string }).id)).toEqual(['item-3', 'item-4'])
      expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('never lets one Provider answer with another Provider cursor', () => {
    const { sink, userData } = open()
    try {
      discover(sink, 'sess-qoder', 'qoder', 'native-shared')
      discover(sink, 'sess-codex', 'codex', 'native-shared')
      runTurn(sink, 'a1', 'sess-qoder', 'qoder', 3, 1_700_000_000_100)
      expect(readHandoffSynced(sink.handle.db, { provider: 'qoder', profile: '', cwd: '/tmp/ws', nativeSessionId: 'native-shared' })).toBe(3)
      expect(readHandoffSynced(sink.handle.db, { provider: 'codex', profile: '', cwd: '/tmp/ws', nativeSessionId: 'native-shared' })).toBeNull()
      const codexPlan = planConversationContinuation(conversation(5), { providerId: 'codex', continuationKey: 'k' }, undefined,
        readHandoffSynced(sink.handle.db, { provider: 'codex', profile: '', cwd: '/tmp/ws', nativeSessionId: 'native-shared' }))
      if (codexPlan.kind === 'blocked') throw new Error(codexPlan.reason)
      expect(codexPlan.missingItems).toHaveLength(5)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('a run whose session never reported a native id records nothing', () => {
    const { sink, userData } = open()
    try {
      runTurn(sink, 'orphan', 'sess-unknown', 'claude', 1, 1_700_000_000_100)
      expect(readHandoffSynced(sink.handle.db, { provider: 'claude', profile: '', cwd: '/tmp/ws', nativeSessionId: 'native-none' })).toBeNull()
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
})