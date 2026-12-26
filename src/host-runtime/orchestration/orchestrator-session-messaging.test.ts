import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'

const AT = 1_700_000_000_000

interface GrantRow {
  revokedAt: number | null
  blockRequests: number
  revocationSource: string | null
}

let dir: string
let sink: EventSink

function exec(type: string, commandId: string, payload: Record<string, unknown>, actor = 'user:local', at = AT) {
  return sink.execute({
    type,
    commandId,
    actor,
    scope: actor === 'system' ? 'system' : 'local',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function grantPair(grantId: string): void {
  expect(exec('session.create', `create-x-${grantId}`, { sessionKey: 'x', provider: 'claude', profile: null, cwd: dir }).kind).toBe('accepted')
  expect(exec('session.create', `create-y-${grantId}`, { sessionKey: 'y', provider: 'claude', profile: null, cwd: dir }).kind).toBe('accepted')
  const commandId = grantId.startsWith('grant:') ? grantId.slice('grant:'.length) : grantId
  expect(exec('session_message.grant', commandId, { callerSessionKey: 'x', targetSessionKey: 'y' }).kind).toBe('accepted')
}

function row(grantId: string): GrantRow | undefined {
  return sink.handle.db.prepare(
    `SELECT revoked_at AS revokedAt, block_requests AS blockRequests, revocation_source AS revocationSource
       FROM orch_p_session_message_grant WHERE grant_id = ?`
  ).get(grantId) as GrantRow | undefined
}

function revokeEvents(grantId: string): Array<{ automatic: number | null }> {
  return sink.handle.db.prepare(
    `SELECT json_extract(payload, '$.automatic') AS automatic FROM orch_event
      WHERE type = 'session_message.grant_revoked' AND json_extract(payload, '$.grantId') = ?
      ORDER BY seq`
  ).all(grantId) as Array<{ automatic: number | null }>
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'scry-session-messaging-decision-'))
  sink = EventSink.open({ userDataDir: dir })
})

afterEach(() => {
  sink.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('F50/F73: explicit revocation upgrades an automatically revoked grant', () => {
  it('records a later explicit revocation and blocks requests on the row', () => {
    grantPair('grant:auto-then-explicit')
    expect(exec('session_message.revoke', 'revoke-auto', { grantId: 'grant:auto-then-explicit', automatic: true }).kind).toBe('accepted')
    expect(row('grant:auto-then-explicit')).toEqual({ revokedAt: AT, blockRequests: 0, revocationSource: 'automatic' })

    const explicit = exec('session_message.revoke', 'revoke-explicit', { grantId: 'grant:auto-then-explicit' }, 'user:local', AT + 10)
    expect(explicit.kind).toBe('accepted')
    expect(explicit.kind === 'accepted' ? explicit.receipt.result : undefined)
      .toEqual({ grantId: 'grant:auto-then-explicit', revokedAt: AT + 10 })
    expect(row('grant:auto-then-explicit')).toEqual({ revokedAt: AT + 10, blockRequests: 1, revocationSource: 'explicit' })
    expect(revokeEvents('grant:auto-then-explicit').map((event) => event.automatic)).toEqual([1, null])
  })

  it('keeps the explicit revocation when an automatic revocation arrives later', () => {
    grantPair('grant:explicit-then-auto')
    expect(exec('session_message.revoke', 'revoke-explicit', { grantId: 'grant:explicit-then-auto' }).kind).toBe('accepted')
    expect(exec('session_message.revoke', 'revoke-auto-later', { grantId: 'grant:explicit-then-auto', automatic: true }, 'user:local', AT + 10).kind).toBe('accepted')

    expect(row('grant:explicit-then-auto')).toEqual({ revokedAt: AT, blockRequests: 1, revocationSource: 'explicit' })
    expect(revokeEvents('grant:explicit-then-auto')).toHaveLength(1)
  })

  it('records nothing new for a repeated explicit revocation', () => {
    grantPair('grant:explicit-twice')
    expect(exec('session_message.revoke', 'revoke-explicit-1', { grantId: 'grant:explicit-twice' }).kind).toBe('accepted')
    const repeated = exec('session_message.revoke', 'revoke-explicit-2', { grantId: 'grant:explicit-twice' }, 'user:local', AT + 10)
    expect(repeated.kind).toBe('accepted')
    expect(repeated.kind === 'accepted' ? repeated.receipt.result : undefined)
      .toEqual({ grantId: 'grant:explicit-twice', revokedAt: AT })
    expect(row('grant:explicit-twice')).toEqual({ revokedAt: AT, blockRequests: 1, revocationSource: 'explicit' })
    expect(revokeEvents('grant:explicit-twice')).toHaveLength(1)
  })

  it('records nothing new for a repeated automatic revocation', () => {
    grantPair('grant:auto-twice')
    expect(exec('session_message.revoke', 'revoke-auto-1', { grantId: 'grant:auto-twice', automatic: true }).kind).toBe('accepted')
    const repeated = exec('session_message.revoke', 'revoke-auto-2', { grantId: 'grant:auto-twice', automatic: true }, 'user:local', AT + 10)
    expect(repeated.kind).toBe('accepted')
    expect(repeated.kind === 'accepted' ? repeated.receipt.result : undefined)
      .toEqual({ grantId: 'grant:auto-twice', revokedAt: AT })
    expect(row('grant:auto-twice')).toEqual({ revokedAt: AT, blockRequests: 0, revocationSource: 'automatic' })
    expect(revokeEvents('grant:auto-twice')).toHaveLength(1)
  })
})
