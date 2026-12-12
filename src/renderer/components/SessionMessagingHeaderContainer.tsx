import { useCallback, useEffect, useState } from 'react'
import type { SessionMessageGrantSummary } from '../../shared/session-messaging-ui'
import { SESSION_MESSAGING_COPY as COPY } from '../constants/session-messaging-copy'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { Button } from './primitives/Button'
import { SessionMessagingHeader } from './SessionMessagingHeader'

const message = ipcErrorMessage

/**
 * What a click on the switch can honestly do. The daemon keeps no per-session switch: "on" means
 * this session has standing grants, and only the user's answer in the grant dialog creates one.
 * So asking for on can only explain that, while asking for off really revokes.
 */
export function switchIntent(current: boolean, request: boolean): 'revoke' | 'explain' {
  if (!request) return 'revoke'
  return current ? 'revoke' : 'explain'
}

/**
 * The session header's cross-session controls (design §8). The session key comes from the
 * conversation page's orchestration projection, so the App never guesses which session the
 * grants belong to. Turning the switch off revokes the standing grants and the credentials in
 * the daemon; the list below it is the same grants, each revocable on its own.
 */
export function SessionMessagingHeaderContainer({ sessionKey }: { sessionKey: string }) {
  const [grants, setGrants] = useState<readonly SessionMessageGrantSummary[]>([])
  const [enabled, setEnabled] = useState(true)
  const [pending, setPending] = useState(0)
  const [stopRequested, setStopRequested] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const reload = useCallback(async () => {
    try {
      const result = await window.scry.sessionMessagingGrants(sessionKey)
      setGrants(result.grants)
      setPending(result.pending)
      setEnabled(result.grants.length > 0)
    } catch (cause) {
      setError(message(cause))
    }
  }, [sessionKey])

  useEffect(() => {
    void reload()
  }, [reload])

  const toggle = useCallback(
    async (next: boolean) => {
      if (switchIntent(enabled, next) === 'explain') {
        setError(COPY.header.turnOnHint)
        return
      }
      try {
        const result = await window.scry.sessionMessagingSetEnabled({ sessionKey, enabled: next })
        setError(result.reason ? result.reason : undefined)
      } catch (cause) {
        setError(message(cause))
      }
      // Whatever happened, the switch shows what the daemon now reports, not what was clicked.
      await reload()
    },
    [enabled, reload, sessionKey]
  )

  const stopAll = useCallback(async () => {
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
        await window.scry.sessionMessagingRevoke(grantId)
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
                {COPY.card.to}：{grant.targetSessionKey}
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
      {error && <p className="session-message-card-error" role="status">{error}</p>}
    </div>
  )
}
