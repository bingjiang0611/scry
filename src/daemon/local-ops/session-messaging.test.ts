import { describe, expect, it } from 'vitest'
import { sessionMessagingLocalOps } from './session-messaging'
import type { DaemonLocalGroupDeps } from './deps'
import type { SessionMessagingAdmin } from '../session-messaging-admin'

function deps(admin?: SessionMessagingAdmin): DaemonLocalGroupDeps {
  return { sessionMessaging: admin } as unknown as DaemonLocalGroupDeps
}

function handler(admin?: SessionMessagingAdmin) {
  const group = sessionMessagingLocalOps(deps(admin)) as Record<string, (...args: unknown[]) => unknown>
  return group
}

const recorded = (): SessionMessagingAdmin & { calls: Array<[string, unknown]> } => {
  const calls: Array<[string, unknown]> = []
  return {
    calls,
    pendingCallers: () => [],
    grants: owner => {
      calls.push(['grants', owner])
      return { sessionKey: typeof owner === 'string' ? owner : 's1', grants: [], pending: 0, enabled: true, requests: [] }
    },
    decideGrant: (input) => { calls.push(['decideGrant', input]); return { granted: false, reason: 'denied_by_user' } },
    revoke: (grantId) => { calls.push(['revoke', grantId]); return { revoked: true } },
    setEnabled: async (input) => { calls.push(['setEnabled', input]); return { enabled: false, revokedGrants: 0, revokedCredentials: 0 } },
    stopAll: (sessionKey) => { calls.push(['stopAll', sessionKey]); return { stopped: true, cancelledRunIds: [] } }
  }
}

describe('session messaging local ops', () => {
  it('forwards each channel as one validated argument object', async () => {
    const admin = recorded()
    const group = handler(admin)
    await group['sessionMessaging:grants']({ sessionKey: 's1' })
    await group['sessionMessaging:grantDecision']({ requestId: 'r', callerSessionKey: 's1', targetSessionKey: 's2', choice: 'session' })
    await group['sessionMessaging:revoke']({ grantId: 'g1' })
    await group['sessionMessaging:setEnabled']({ sessionKey: 's1', enabled: false })
    await group['sessionMessaging:stopAll']({ sessionKey: 's1' })
    expect(admin.calls.map(([name]) => name)).toEqual(['grants', 'decideGrant', 'revoke', 'setEnabled', 'stopAll'])
    expect(admin.calls[1]?.[1]).toEqual({ requestId: 'r', callerSessionKey: 's1', targetSessionKey: 's2', choice: 'session' })
  })

  it('requires a requestId even for a well-formed pair', async () => {
    const group = handler(recorded())
    await expect(group['sessionMessaging:grantDecision']({ callerSessionKey: 's1', targetSessionKey: 's2', choice: 'session' }))
      .rejects.toThrow('invalid_request')
  })

  it('refuses an unknown choice instead of guessing one', async () => {
    const group = handler(recorded())
    await expect(group['sessionMessaging:grantDecision']({ callerSessionKey: 's1', targetSessionKey: 's2', choice: 'always' }))
      .rejects.toThrow('invalid_request')
  })

  it('refuses a missing or non-object argument', async () => {
    const group = handler(recorded())
    await expect(group['sessionMessaging:grants']()).rejects.toThrow('invalid_request')
    await expect(group['sessionMessaging:revoke']('g1')).rejects.toThrow('invalid_request')
    await expect(group['sessionMessaging:revoke']({ grantId: '' })).rejects.toThrow('invalid_request')
    await expect(group['sessionMessaging:setEnabled']({ sessionKey: 's1', enabled: 'yes' })).rejects.toThrow('invalid_request')
  })

  it('reports one reason when the daemon has no orchestration store', async () => {
    const group = handler(undefined)
    await expect(group['sessionMessaging:grants']({ sessionKey: 's1' })).rejects.toThrow('orchestration_unavailable')
    await expect(group['sessionMessaging:stopAll']({ sessionKey: 's1' })).rejects.toThrow('orchestration_unavailable')
  })
})
