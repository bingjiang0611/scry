import { Button } from './primitives/Button'
import { ModalFrame } from './ModalFrame'
import type { SessionMessageGrantChoice, SessionMessageGrantRequest } from '../../shared/session-messaging-ui'
import { SESSION_MESSAGING_COPY as COPY } from '../constants/session-messaging-copy'
import './session-messaging.css'

/** The three answers to the first message of a session pair; default is deny (design §4.3). */
export function SessionMessageGrantDialog({
  request,
  busy,
  onDecide,
  onClose
}: {
  request: SessionMessageGrantRequest
  busy: boolean
  onDecide: (choice: SessionMessageGrantChoice) => void
  onClose: () => void
}) {
  const caller = request.callerTitle ?? request.callerSessionKey
  const target = request.targetTitle ?? request.targetSessionKey
  return (
    <ModalFrame labelledBy="session-message-grant-title" closeDisabled={busy} onClose={onClose}>
      <h2 id="session-message-grant-title" className="session-message-grant-title">
        {COPY.grant.title}
      </h2>
      <p className="session-message-grant-body">{COPY.grant.body(caller, target)}</p>
      {request.message && <blockquote className="session-message-preview">{request.message}</blockquote>}
      <p className="session-message-grant-scope">{COPY.grant.scope}</p>
      <ul className="session-message-grant-choices">
        <li>
          <Button variant="secondary" disabled={busy} onClick={() => onDecide('once')}>
            {COPY.grant.once}
          </Button>
          <span className="session-message-grant-hint">{COPY.grant.onceHint}</span>
        </li>
        <li>
          <Button variant="primary" disabled={busy} onClick={() => onDecide('session')}>
            {COPY.grant.session}
          </Button>
          <span className="session-message-grant-hint">{COPY.grant.sessionHint}</span>
        </li>
        <li>
          <Button variant="quiet" disabled={busy} onClick={() => onDecide('deny')}>
            {COPY.grant.deny}
          </Button>
          <span className="session-message-grant-hint">{COPY.grant.denyHint}</span>
        </li>
      </ul>
    </ModalFrame>
  )
}
