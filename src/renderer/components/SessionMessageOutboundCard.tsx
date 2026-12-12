import { Button } from './primitives/Button'
import type { SessionMessageOutboundCard as OutboundCard } from '../../shared/session-messaging-ui'
import type { SessionMessageMode } from '../../shared/session-messaging'
import { SESSION_MESSAGING_COPY as COPY } from '../constants/session-messaging-copy'
import './session-messaging.css'

/**
 * A 侧的出站卡片（设计 §8）：目标、模式、投递状态、跳数，被拒时给出错误码。
 * 它只显示宿主报告过的事实；`pending` 表示「还没回话」，不表示「已经送到」。
 */
export function SessionMessageOutboundCard({ card }: { card: OutboundCard }) {
  const target = card.targetTitle ?? card.targetSessionKey
  const mode = COPY.mode[card.mode as SessionMessageMode] ?? card.mode
  const delivery = COPY.delivery[card.delivery]
  return (
    <article className="session-message-card" aria-label={COPY.card.title}>
      <header className="session-message-card-head">
        <span className="session-message-card-title">{COPY.card.title}</span>
        <span className={`session-message-delivery is-${card.delivery}`}>{delivery}</span>
      </header>
      <dl className="session-message-card-facts">
        <div>
          <dt>{COPY.card.to}</dt>
          <dd>{target}</dd>
        </div>
        <div>
          <dt>{COPY.card.mode}</dt>
          <dd>{mode}</dd>
        </div>
        <div>
          <dt>{COPY.card.hop}</dt>
          <dd>{card.hop}</dd>
        </div>
        {card.runId ? (
          <div>
            <dt>{COPY.card.run}</dt>
            <dd className="session-message-run">{card.runId}</dd>
          </div>
        ) : null}
      </dl>
      {card.delivery === 'queued' && card.queuePosition !== undefined ? (
        <p className="session-message-card-note">{COPY.card.queuePosition(card.queuePosition)}</p>
      ) : null}
      {card.delivery === 'rejected' && card.errorCode ? (
        <p className="session-message-card-error" role="status">
          {COPY.card.rejected(card.errorCode)}
          {card.errorMessage ? <span className="session-message-card-error-detail">{card.errorMessage}</span> : null}
        </p>
      ) : null}
    </article>
  )
}

/** Grant list row: one remembered pair, revocable at any time. */
export function SessionMessageGrantRow({
  grant,
  revoking,
  onRevoke
}: {
  grant: { grantId: string; callerTitle: string | null; callerSessionKey: string; createdAt: string }
  revoking: boolean
  onRevoke: (grantId: string) => void
}) {
  const caller = grant.callerTitle ?? grant.callerSessionKey
  return (
    <li className="session-message-grant-row">
      <span className="session-message-grant-caller">{caller}</span>
      <span className="session-message-grant-since">{COPY.grants.created(grant.createdAt)}</span>
      <Button variant="quiet" size="sm" disabled={revoking} onClick={() => onRevoke(grant.grantId)}>
        {COPY.grants.revoke}
      </Button>
    </li>
  )
}
