import type { SessionMessageSource } from '../../shared/session-messaging-ui'
import { SESSION_MESSAGING_COPY as COPY } from '../constants/session-messaging-copy'
import './session-messaging.css'

/**
 * B 侧的来源徽标（设计 §8）：这一轮由别的会话的 agent 发来，点开跳到 A 里那条出站卡片。
 * 徽标本身是按钮，键盘可达；文案里只说来源，不把 agent 说成用户。
 */
export function SessionMessageSourceBadge({
  source,
  onOpen
}: {
  source: SessionMessageSource
  onOpen: (messageId: string) => void
}) {
  const caller = source.callerTitle ?? COPY.unknownSession
  return (
    <button
      type="button"
      className="session-message-badge"
      aria-label={COPY.badge.open(caller)}
      onClick={() => onOpen(source.messageId)}
    >
      <span className="session-message-badge-dot" aria-hidden="true" />
      {COPY.badge.prefix}「{caller}」{COPY.badge.suffix}
    </button>
  )
}
