import { useCallback, useState } from 'react'
import type { SessionMessageGrantChoice } from '../../shared/session-messaging-ui'
import { SESSION_MESSAGING_COPY as COPY } from '../constants/session-messaging-copy'
import { ipcErrorMessage as message } from '../constants/ipc-error-copy'
import { useSessionMessages } from '../hooks/useSessionMessages'
import { Button } from './primitives/Button'
import { SessionMessagingHeader } from './SessionMessagingHeader'
import { SessionMessageGrantDialog } from './SessionMessageGrantDialog'

type Owner = { sessionKey: string } | { runId: string }

export function SessionMessagingHeaderContainer(owner: Owner) {
  const id = 'sessionKey' in owner ? owner.sessionKey : owner.runId
  const byRun = 'runId' in owner
  return <SessionControls key={byRun + ':' + id} id={id} byRun={byRun} />
}

function SessionControls({ id, byRun }: { id: string; byRun: boolean }) {
  const read = useCallback(() => window.scry.sessionMessagingGrants(byRun ? { runId: id } : id), [byRun, id])
  const { data, reload, error: readError } = useSessionMessages(read)
  const sessionKey = byRun ? data?.sessionKey : id
  const { enabled = false, pending = 0, grants = [], requests = [] } = data ?? {}
  const [stopRequested, setStopRequested] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const request = requests.find(row => row.callerSessionKey === sessionKey && row.expiresAt > Date.now())

  const decide = async (choice: SessionMessageGrantChoice) => {
    if (!request || busy) return
    setBusy(true)
    try {
      const { requestId, callerSessionKey, targetSessionKey } = request
      const result = await window.scry.sessionMessagingGrantDecision({ requestId, callerSessionKey, targetSessionKey, choice })
      setError(result.granted || result.reason === 'denied_by_user' ? undefined
        : result.reason === 'expired' ? COPY.grant.expired : COPY.grant.failed)
    } catch (cause) {
      setError(message(cause))
    } finally {
      await reload()
      setBusy(false)
    }
  }

  const toggle = async (next: boolean) => {
    if (!sessionKey) return
    try {
      const result = await window.scry.sessionMessagingSetEnabled({ sessionKey, enabled: next })
      setError(result.reason ? message(result.reason) : undefined)
    } catch (cause) {
      setError(message(cause))
    }
    await reload()
  }

  const stopAll = useCallback(async () => {
    if (!sessionKey) return
    setStopping(true)
    try {
      const result = await window.scry.sessionMessagingStopAll(sessionKey)
      setError(result.reason ? result.reason : undefined)
      setStopRequested(result.stopped)
      await reload()
    } catch (cause) {
      setError(message(cause))
    } finally {
      setStopping(false)
    }
  }, [reload, sessionKey])

  const revoke = useCallback(
    async (grantId: string) => {
      try {
        const result = await window.scry.sessionMessagingRevoke(grantId)
        setError(result.revoked ? undefined : message(result.reason))
        await reload()
      } catch (cause) {
        setError(message(cause))
      }
    },
    [reload]
  )

  return (
    <div className="session-messaging-controls">
      <SessionMessagingHeader
        model={{ enabled, pending, stopRequested }}
        stopping={stopping}
        onToggle={(next) => void toggle(next)}
        onStopAll={() => void stopAll()}
      />
      {enabled && grants.length > 0 && (
        <ul className="session-message-grant-list" aria-label={COPY.grants.title}>
          {grants.map((grant) => (
            <li className="session-message-grant-row" key={grant.grantId}>
              <span className="session-message-grant-caller">
                {COPY.card.to}：{grant.targetTitle || grant.targetSessionKey}
              </span>
              <span className="session-message-grant-since">
                {COPY.grants.created(new Date(grant.createdAt).toLocaleString())}
              </span>
              <Button size="sm" variant="quiet" onClick={() => void revoke(grant.grantId)}>
                {COPY.grants.revoke}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {(error || readError) && <p className="session-message-card-error" role="status">{error ?? readError}</p>}
      {request && <SessionMessageGrantDialog key={request.requestId} request={request} busy={busy}
        onDecide={choice => void decide(choice)} onClose={() => void decide('deny')} />}
    </div>
  )
}
