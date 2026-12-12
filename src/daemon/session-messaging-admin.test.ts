import { describe, expect, it } from 'vitest'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import { createSessionMessagingAdmin, type SessionMessagingAdminDeps } from './session-messaging-admin'

interface GrantRow {
  grant_id: string
  caller_session_key: string
  target_session_key: string
  created_at: number
  revoked_at: number | null
}

function fakeSink(input: { rows?: GrantRow[]; reject?: string; rejectFrom?: number } = {}) {
  const commands: OrchestrationCommand[] = []
  const rows = input.rows ?? []
  const sink = {
    handle: {
      db: {
        prepare: () => ({
          all: (sessionKey: string) => rows.filter((row) => row.caller_session_key === sessionKey),
          get: () => ({ n: 0 })
        })
      }
    },
    execute: (command: OrchestrationCommand) => {
      if (input.reject) return { kind: 'rejected', reason: input.reject }
      if (input.rejectFrom !== undefined && commands.length + 1 >= input.rejectFrom && command.type === 'session_message.revoke') {
        return { kind: 'rejected', reason: 'invalid_target' }
      }
      commands.push(command)
      return { kind: 'recorded', seq: commands.length }
    }
  }
  return { sink: sink as unknown as EventSink, commands }
}

function admin(deps: Partial<SessionMessagingAdminDeps>, sink: EventSink | undefined) {
  return createSessionMessagingAdmin({ sink: () => sink, now: () => 1_700_000_000_000, ...deps })
}

describe('session messaging admin', () => {
  it('stores the same grant id that it hands to the ui', () => {
    const { sink, commands } = fakeSink()
    const result = admin({}, sink).decideGrant({
      callerSessionKey: 's1',
      targetSessionKey: 's2',
      choice: 'session'
    })
    expect(result.granted).toBe(true)
    const grantId = result.grantId ?? ''
    expect(commands[0]?.payload).toMatchObject({ grantId })
    expect(admin({}, sink).revoke(grantId)).toEqual({ revoked: true })
  })

  it('writes one grant command for a session-wide answer', () => {
    const { sink, commands } = fakeSink()
    const result = admin({}, sink).decideGrant({
      callerSessionKey: 's1',
      targetSessionKey: 's2',
      choice: 'session'
    })
    expect(result.granted).toBe(true)
    expect(commands).toHaveLength(1)
    expect(commands[0]?.type).toBe('session_message.grant')
    expect(commands[0]?.payload).toEqual({
      grantId: `grant:${commands[0]?.commandId}`,
      callerSessionKey: 's1',
      targetSessionKey: 's2'
    })
    expect(result.grantId).toBe(`grant:${commands[0]?.commandId}`)
  })

  it('refuses to leave a standing grant for a single-message answer', () => {
    const { sink, commands } = fakeSink()
    const result = admin({}, sink).decideGrant({ callerSessionKey: 's1', targetSessionKey: 's2', choice: 'once' })
    expect(result).toEqual({ granted: false, reason: 'session_message_once_requires_send_path' })
    expect(commands).toHaveLength(0)
  })

  it('writes nothing when the user denies', () => {
    const { sink, commands } = fakeSink()
    expect(admin({}, sink).decideGrant({ callerSessionKey: 's1', targetSessionKey: 's2', choice: 'deny' }))
      .toEqual({ granted: false, reason: 'denied_by_user' })
    expect(commands).toHaveLength(0)
  })

  it('reports the authority reason instead of claiming a grant', () => {
    const { sink } = fakeSink({ reject: 'invalid_target' })
    expect(admin({}, sink).decideGrant({ callerSessionKey: 's1', targetSessionKey: 's2', choice: 'session' }))
      .toEqual({ granted: false, reason: 'invalid_target' })
  })

  it('lists only active grants of the asking session', () => {
    const { sink } = fakeSink({
      rows: [
        { grant_id: 'g1', caller_session_key: 's1', target_session_key: 's2', created_at: 5, revoked_at: null },
        { grant_id: 'g2', caller_session_key: 's9', target_session_key: 's2', created_at: 6, revoked_at: null }
      ]
    })
    expect(admin({}, sink).grants('s1').grants.map((grant) => grant.grantId)).toEqual(['g1'])
  })

  it('revokes by writing the revoke command for that grant id', () => {
    const { sink, commands } = fakeSink()
    expect(admin({}, sink).revoke('grant:abc')).toEqual({ revoked: true })
    expect(commands.map((command) => command.type)).toEqual(['session_message.revoke'])
    expect(commands[0]?.payload).toEqual({ grantId: 'grant:abc' })
  })

  it('turning the switch off withdraws every standing grant, the credentials and the running work', async () => {
    const released: string[] = []
    const { sink, commands } = fakeSink({
      rows: [
        { grant_id: 'g1', caller_session_key: 's1', target_session_key: 's2', created_at: 5, revoked_at: null },
        { grant_id: 'g2', caller_session_key: 's1', target_session_key: 's3', created_at: 5, revoked_at: null }
      ]
    })
    const result = await admin(
      { releaseSession: async (sessionKey) => { released.push(sessionKey); return 4 } },
      sink
    ).setEnabled({ sessionKey: 's1', enabled: false })
    expect(result).toEqual({ enabled: false, revokedGrants: 2, revokedCredentials: 4 })
    expect(released).toEqual(['s1'])
    expect(commands.map((command) => command.type)).toEqual([
      'session_message.revoke',
      'session_message.revoke',
      'session.stop_subtasks'
    ])
  })

  it('says the credentials could not be revoked instead of reporting a completed off', async () => {
    const { sink } = fakeSink({
      rows: [{ grant_id: 'g1', caller_session_key: 's1', target_session_key: 's2', created_at: 5, revoked_at: null }]
    })
    // No releaseSession: the daemon holds no injection host, so no credential can be dropped.
    const result = await admin({}, sink).setEnabled({ sessionKey: 's1', enabled: false })
    expect(result.revokedCredentials).toBe(0)
    expect(result.reason).toBe('credential_release_unavailable')
  })

  it('reports a partial revoke instead of calling the switch off', async () => {
    const { sink } = fakeSink({
      rows: [
        { grant_id: 'g1', caller_session_key: 's1', target_session_key: 's2', created_at: 5, revoked_at: null },
        { grant_id: 'g2', caller_session_key: 's1', target_session_key: 's3', created_at: 5, revoked_at: null }
      ],
      rejectFrom: 2
    })
    const result = await admin({ releaseSession: async () => 1 }, sink).setEnabled({ sessionKey: 's1', enabled: false })
    expect(result.revokedGrants).toBe(1)
    expect(result.reason).toBe('partial_revoke')
  })

  it('turning the switch on writes nothing', async () => {
    const { sink, commands } = fakeSink()
    expect(await admin({}, sink).setEnabled({ sessionKey: 's1', enabled: true }))
      .toEqual({ enabled: true, revokedGrants: 0, revokedCredentials: 0 })
    expect(commands).toHaveLength(0)
  })

  it('stop-all is one command scoped to the session', () => {
    const { sink, commands } = fakeSink()
    expect(admin({}, sink).stopAll('s1')).toEqual({ stopped: true, cancelledRunIds: [] })
    expect(commands[0]?.type).toBe('session.stop_subtasks')
    expect(commands[0]?.payload).toEqual({ sessionKey: 's1' })
  })

  it('says so when the orchestration store is not available', () => {
    expect(admin({}, undefined).decideGrant({ callerSessionKey: 's1', targetSessionKey: 's2', choice: 'session' }))
      .toEqual({ granted: false, reason: 'orchestration_unavailable' })
    expect(admin({}, undefined).stopAll('s1')).toEqual({ stopped: false, cancelledRunIds: [], reason: 'orchestration_unavailable' })
    expect(() => admin({}, undefined).grants('s1')).toThrow('orchestration_unavailable')
  })
})
