import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { SessionMessagingHeaderContainer } from '../../src/renderer/components/SessionMessagingHeaderContainer'
import { SessionMessageGrantDialog } from '../../src/renderer/components/SessionMessageGrantDialog'
import { SessionMessageSourceBadge } from '../../src/renderer/components/SessionMessageSourceBadge'
import { SessionMessageOutboundCard } from '../../src/renderer/components/SessionMessageOutboundCard'
import '../../src/renderer/components/session-messaging.css'
import type { SessionMessageGrantSummary, SessionMessageOutboundCard as Card } from '../../src/shared/session-messaging-ui'

/**
 * The renderer half of the cross-session messaging UI, mounted the way the conversation view mounts
 * it, so a real Electron window can click through the header, the grant dialog, the source badge and
 * the outbound card. The IPC surface is stubbed here; the components and their logic are the shipped
 * ones, which is what this slice is allowed to prove.
 */

const mode = new URLSearchParams(location.search).get('mode') ?? 'container'
const state = window as unknown as { __decisions: string[]; __opened: string[]; __revoked: string[] }
state.__decisions = []
state.__opened = []
state.__revoked = []

const GRANT: SessionMessageGrantSummary = {
  grantId: 'grant-1',
  callerSessionKey: 'sess-a',
  callerTitle: '会话 A',
  targetSessionKey: 'sess-b',
  createdAt: 1_700_000_000_000
}

const CARD: Card = {
  messageId: 'sess-a:7',
  callerSessionKey: 'sess-a',
  targetSessionKey: 'sess-b',
  targetTitle: '会话 B',
  mode: 'steer',
  delivery: 'rejected',
  hop: 2,
  errorCode: 'hop_limit_exceeded',
  errorMessage: '转发次数已达上限',
  createdAt: 1_700_000_000_000
}

function stubHost(grants: SessionMessageGrantSummary[], pending: number): void {
  const host = window as unknown as { scry: Record<string, unknown> }
  host.scry = {
    sessionMessagingGrants: async () => ({ grants, pending }),
    sessionMessagingSetEnabled: async (input: { enabled: boolean }) => ({
      enabled: input.enabled,
      revokedGrants: 0,
      revokedCredentials: 0,
      ...(input.enabled ? {} : { reason: 'credential_release_unavailable' })
    }),
    sessionMessagingStopAll: async () => ({ stopped: pending }),
    sessionMessagingRevoke: async (grantId: string) => {
      state.__revoked.push(grantId)
      return { revoked: true }
    }
  }
}

function DialogDemo(): React.JSX.Element {
  const [busy, setBusy] = useState(false)
  return (
    <SessionMessageGrantDialog
      request={{ callerSessionKey: 'sess-a', callerTitle: '会话 A', targetSessionKey: 'sess-b', targetTitle: '会话 B' }}
      busy={busy}
      onDecide={(choice) => {
        state.__decisions.push(choice)
        setBusy(false)
      }}
      onClose={() => state.__decisions.push('closed')}
    />
  )
}

function mount(): React.JSX.Element {
  if (mode === 'container') {
    stubHost([GRANT], 2)
    return <SessionMessagingHeaderContainer sessionKey="sess-a" />
  }
  if (mode === 'empty') {
    stubHost([], 0)
    return <SessionMessagingHeaderContainer sessionKey="sess-a" />
  }
  if (mode === 'dialog') return <DialogDemo />
  if (mode === 'badge') {
    return (
      <SessionMessageSourceBadge
        source={{ callerSessionKey: 'sess-a', callerTitle: '会话 A', messageId: 'sess-a:7' }}
        onOpen={(messageId) => state.__opened.push(messageId)}
      />
    )
  }
  return (
    <div style={{ padding: 16 }}>
      <SessionMessageOutboundCard card={CARD} />
    </div>
  )
}

createRoot(document.getElementById('root') as HTMLElement).render(mount())
