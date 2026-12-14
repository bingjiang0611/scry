import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import { SESSION_MESSAGING_LIMITS } from '../../shared/session-messaging-limits'
import type { AgentCommandIdentity } from './types'

const PEER = `peer:${'a'.repeat(64)}`
const CALLER = 'sess-a'
const TARGET = 'sess-b'
const CALLER_RUN = 'run-a'
const GRANT_ID = 'grant:g1'
const AT = 1_700_000_000_000

function open() {
  const userData = mkdtempSync(join(tmpdir(), 'scry-agent-audit-'))
  return { sink: EventSink.open({ userDataDir: userData, authorizedActors: [PEER] }), userData }
}

function exec(sink: EventSink, input: { type: string; commandId: string; payload: Record<string, unknown>; agent?: AgentCommandIdentity; actor?: string; at?: number }) {
  const payload = input.payload
  return sink.execute({
    type: input.type,
    commandId: input.commandId,
    actor: input.actor ?? PEER,
    scope: 'local',
    at: input.at ?? AT,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload)),
    ...(input.agent ? { agent: input.agent } : {})
  } as never)
}

function seed(sink: EventSink): void {
  for (const sessionKey of [CALLER, TARGET]) {
    const created = exec(sink, { type: 'session.create', commandId: `session-${sessionKey}`, payload: { sessionKey, provider: 'claude', profile: null, cwd: '/w' } })
    expect(created).toMatchObject({ kind: 'accepted' })
  }
  const submitted = exec(sink, {
    type: 'run.submit',
    commandId: 'submit-a',
    payload: {
      runId: CALLER_RUN,
      sessionKey: CALLER,
      provider: 'claude',
      profile: null,
      cwd: '/w',
      claimMode: 'immediate',
      dispatchImmediately: true,
      permissionMode: 'auto_accept_edits'
    }
  })
  expect(submitted).toMatchObject({ kind: 'accepted' })
  const granted = exec(sink, {
    type: 'session_message.grant',
    commandId: 'g1',
    payload: { callerSessionKey: CALLER, targetSessionKey: TARGET }
  })
  expect(granted).toMatchObject({ kind: 'accepted' })
}

function identity(overrides: Partial<AgentCommandIdentity> = {}): AgentCommandIdentity {
  return {
    sessionKey: CALLER,
    providerSessionKey: 'psess-caller',
    runId: CALLER_RUN,
    hop: 0,
    grantId: GRANT_ID,
    permissionMode: 'auto_accept_edits',
    workspaceKey: 'git:/w',
    ...overrides
  }
}

function send(sink: EventSink, runId: string, claimMode: 'immediate' | 'queued', overrides: Partial<AgentCommandIdentity> = {}) {
  const agent = identity(overrides)
  return exec(sink, {
    type: 'run.submit',
    commandId: `send-${runId}`,
    actor: `agent:${agent.providerSessionKey}`,
    agent,
    payload: {
      runId,
      sessionKey: TARGET,
      provider: 'claude',
      profile: null,
      cwd: '/w',
      claimMode,
      permissionMode: 'default',
      hop: 1,
      workspaceKey: 'git:/w'
    }
  })
}

describe('W32-A audit: the legacy session-binding path does not relabel an agent run', () => {
  it('persists the chain and the tier an agent send asked for', () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const agent = identity()
      const sent = exec(sink, {
        type: 'run.submit',
        commandId: 'send-chain',
        actor: `agent:${agent.providerSessionKey}`,
        agent,
        payload: {
          runId: 'run-b-chain',
          sessionKey: TARGET,
          provider: 'claude',
          profile: null,
          cwd: '/w',
          claimMode: 'immediate',
          permissionMode: 'default',
          hop: 1,
          workspaceKey: 'git:/w',
          parentRunId: CALLER_RUN
        }
      })
      expect(sent).toMatchObject({ kind: 'accepted' })
      const run = sink.getRun('run-b-chain')
      expect(run?.parentRunId).toBe(CALLER_RUN)
      expect(run?.permissionMode).toBe('default')
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('writes author=agent when an agent-origin run binds its session', () => {
    const { sink, userData } = open()
    try {
      for (const sessionKey of [CALLER, TARGET]) {
        exec(sink, { type: 'session.create', commandId: `bound-session-${sessionKey}`, payload: { sessionKey, provider: 'claude', profile: null, cwd: '/w' } })
      }
      exec(sink, {
        type: 'run.submit',
        commandId: 'bound-submit',
        payload: {
          runId: 'run-bound',
          sessionKey: null,
          provider: 'claude',
          profile: null,
          cwd: '/w',
          claimMode: 'immediate',
          dispatchImmediately: true,
          permissionMode: 'default',
          origin: 'agent'
        }
      })
      const bound = exec(sink, {
        type: 'run.effect_result',
        commandId: 'bound-bind',
        payload: { runId: 'run-bound', step: 'session_bound', nativeSessionId: 'ns-bound', attachNative: true }
      })
      expect(bound).toMatchObject({ kind: 'accepted' })
      const turn = sink.getTurnByRunId('run-bound')
      expect(turn?.author).toBe('agent')
    } finally {
      rmSync(userData, { recursive: true, force: true })
    }
  })
})

describe('W32-A audit: an agent turn is the agent everywhere it is written', () => {
  it('records origin=agent on the run and author=agent on the turn', () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      expect(send(sink, 'run-b1', 'immediate').kind).toBe('accepted')
      expect(sink.getRun('run-b1')?.origin).toBe('agent')
      expect(sink.getTurnByRunId('run-b1')?.author).toBe('agent')
      // The event log is what the trace and the export replay; it must say the same thing.
      const intent = sink.listEvents().find((event) => event.type === 'run.intent_recorded' && event.runId === 'run-b1')
      const turn = sink.listEvents().find((event) => event.type === 'turn.began' && event.runId === 'run-b1')
      expect(intent?.payload.origin).toBe('agent')
      expect(turn?.payload.author).toBe('agent')
      const raw = sink.handle.db.prepare('SELECT author FROM orch_p_turn WHERE run_id = ?').get('run-b1') as { author: string }
      expect(raw.author).toBe('agent')
      expect(raw.author).not.toBe('user')
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('does not let a caller-supplied author or origin turn an agent turn into the user', () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      const agent = identity()
      const payload = {
        runId: 'run-b2',
        sessionKey: TARGET,
        provider: 'claude',
        profile: null,
        cwd: '/w',
        claimMode: 'immediate',
        permissionMode: 'default',
        hop: 1,
        workspaceKey: 'git:/w',
        origin: 'local'
      }
      expect(exec(sink, { type: 'run.submit', commandId: 'send-b2', actor: `agent:${agent.providerSessionKey}`, agent, payload }).kind).toBe('accepted')
      expect(sink.getRun('run-b2')?.origin).toBe('agent')
      expect(sink.getTurnByRunId('run-b2')?.author).toBe('agent')
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
})

describe('W32-A stability: a revoked credential does not drop a queued agent message', () => {
  it('keeps the queued run and lets it release after the grant is revoked and the caller run stops', () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      // The target is busy, so the agent's message waits in the durable queue.
      expect(
        exec(sink, {
          type: 'run.submit',
          commandId: 'target-live',
          payload: { runId: 'run-b-live', sessionKey: TARGET, provider: 'claude', profile: null, cwd: '/w', claimMode: 'immediate', dispatchImmediately: true }
        }).kind
      ).toBe('accepted')
      expect(send(sink, 'run-b-queued', 'queued').kind).toBe('accepted')
      expect(sink.getRun('run-b-queued')).toMatchObject({ lifecycle: 'queued', queuePosition: 1 })

      // The credential/grant goes away and the caller run is stopped afterwards.
      expect(
        exec(sink, { type: 'session_message.revoke', commandId: 'revoke-1', payload: { grantId: GRANT_ID } }).kind
      ).toBe('accepted')
      expect(
        exec(sink, { type: 'run.stop', commandId: 'stop-caller', payload: { runId: CALLER_RUN, shadowOnly: true } }).kind
      ).toBe('accepted')

      // Writing more is now refused, but the message already accepted is still there and releasable.
      expect(send(sink, 'run-b-after-revoke', 'queued').kind).toBe('rejected')
      expect(sink.getRun('run-b-queued')).toMatchObject({ lifecycle: 'queued' })
      expect(sink.getRun('run-b-queued')?.revSeq).toBeGreaterThan(0)
      expect(sink.getRun('run-b-queued')).toMatchObject({ lifecycle: 'queued', queuePosition: 1 })
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })

  it('counts accepted sends per kind so an operator can read the ceiling usage', () => {
    const { sink, userData } = open()
    try {
      seed(sink)
      expect(send(sink, 'run-b1', 'immediate').kind).toBe('accepted')
      const rows = sink.handle.db
        .prepare('SELECT kind, count FROM orch_p_session_message_counter ORDER BY kind')
        .all() as Array<{ kind: string; count: number }>
      expect(rows.map((row) => row.kind)).toEqual(['per_caller_run', 'per_pair_per_minute', 'per_workspace_per_ten_minutes'])
      expect(rows.every((row) => row.count === 1)).toBe(true)
      expect(SESSION_MESSAGING_LIMITS.maxHop).toBe(3)
    } finally {
      sink.close()
      rmSync(userData, { recursive: true, force: true })
    }
  })
})
