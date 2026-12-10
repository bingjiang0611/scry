import { Button } from './primitives/Button'
import type { SessionMessagingHeaderModel } from '../../shared/session-messaging-ui'
import { SESSION_MESSAGING_COPY as COPY } from '../constants/session-messaging-copy'
import './session-messaging.css'

/**
 * 会话头部的跨会话控件（设计 §8）：一个开关加一个「停止全部」。
 * 关闭等于撤销本会话全部凭据并拒绝后续消息；停止全部只影响 agent 发起的工作。
 */
export function SessionMessagingHeader({
  model,
  stopping,
  onToggle,
  onStopAll
}: {
  model: SessionMessagingHeaderModel
  stopping: boolean
  onToggle: (enabled: boolean) => void
  onStopAll: () => void
}) {
  return (
    <div className="session-messaging-header">
      <button
        type="button"
        role="switch"
        aria-checked={model.enabled}
        aria-label={COPY.header.toggle}
        className={`session-messaging-toggle${model.enabled ? ' is-on' : ''}`}
        onClick={() => onToggle(!model.enabled)}
      >
        <span className="session-messaging-toggle-label">{COPY.header.toggle}</span>
        <span className="session-messaging-toggle-state">
          {model.enabled ? COPY.header.on : COPY.header.off}
        </span>
      </button>
      <span className="session-messaging-header-hint">
        {stopping
          ? COPY.header.stopping
          : model.stopRequested
            ? COPY.header.stopped
            : model.enabled
              ? COPY.header.stopAllHint(model.pending)
              : COPY.header.offHint}
      </span>
      <Button
        variant="secondary"
        size="sm"
        disabled={stopping || model.pending === 0}
        title={COPY.header.stopAllHint(model.pending)}
        onClick={onStopAll}
      >
        {stopping ? COPY.header.stopping : COPY.header.stopAll}
      </Button>
    </div>
  )
}
