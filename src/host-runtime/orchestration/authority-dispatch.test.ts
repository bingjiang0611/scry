import { describe, it, expect } from 'vitest'
import { buildSubmitCommandForAuthority, type AuthorityImmediateDispatchChecks } from './authority-dispatch'
import type { EventSink } from './event-sink'

const UNBOUND = '/userData/unbound-chats/00000000-0000-4000-8000-000000000000'
const PROJECT = '/project'
const sink = { getNextTurnOrdinal: () => 0 } as unknown as EventSink

function checks(): AuthorityImmediateDispatchChecks {
  return {
    authorizeWorkspace: (cwd, scope) => {
      if (cwd !== PROJECT && (scope !== 'local' || cwd !== UNBOUND)) throw new Error('workspace_not_authorized')
      return cwd
    },
    isPeerAuthorized: () => true,
    isProviderAuthenticating: () => false
  }
}

function build(grantScope: 'local' | 'remote', cwd: string) {
  return buildSubmitCommandForAuthority({
    sink,
    actor: 'user:local',
    leaseOwner: 'test',
    pendingTtlMs: 60_000,
    now: 1,
    sessionKey: null,
    input: {
      grantScope,
      commandId: `cmd-${grantScope}-${cwd}`,
      detail: JSON.stringify({ providerId: 'claude', cwd }),
      immediateDispatch: checks()
    },
    preparedBody: undefined
  })
}

describe('authority immediate dispatch workspace check', () => {
  it('dispatches the exact unbound-chat directory for the App grant', () => {
    expect(build('local', UNBOUND).cmd.payload.dispatchImmediately).toBe(true)
  })

  it('does not extend the local fallback to a device grant', () => {
    expect(build('remote', UNBOUND).cmd.payload.dispatchImmediately).toBeUndefined()
    expect(build('remote', PROJECT).cmd.payload.dispatchImmediately).toBe(true)
  })

  it('still refuses a non-unbound directory for the App grant', () => {
    expect(build('local', '/userData/unbound-chats/nested').cmd.payload.dispatchImmediately).toBeUndefined()
  })
})
