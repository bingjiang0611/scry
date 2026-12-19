import { useState } from 'react'
import type { BackgroundExtensionUi } from '@shared/background-work'
import type { TraceLiveHealth } from '../../hooks/useAgentSession'
import type { runStopStatus } from '../../run-stop-status'
import type { backgroundWorkStatus } from '../../background-work-status'
import { CONVERSATION_COPY } from '../../constants/conversation-copy'
import { COMPOSER_ATTENTION_COPY } from '../../constants/composer-attention-copy'
import { Icon } from '../primitives/Icon'
import { RunElapsed } from './RunElapsed'

export function TurnLiveStatus({
  stopStatus,
  backgroundStatus,
  extensionUi,
  traceHealth,
  runStartedAt
}: {
  stopStatus: ReturnType<typeof runStopStatus>
  backgroundStatus?: ReturnType<typeof backgroundWorkStatus>
  extensionUi?: BackgroundExtensionUi
  traceHealth?: TraceLiveHealth
  runStartedAt: number
}) {
  const [traceDetailOpen, setTraceDetailOpen] = useState(false)
  const [extOpen, setExtOpen] = useState(false)
  const extensionItems = extensionUi
    ? [...extensionUi.statuses.map((status) => status.text), ...extensionUi.widgets.flatMap((widget) => widget.lines)]
    : []
  const label = backgroundStatus?.label ?? stopStatus.label
  const hint = backgroundStatus?.hint ?? stopStatus.hint

  return (
    <div
      className="turn-live-status"
      role="status"
      aria-live="polite"
      data-stop-tone={stopStatus.tone}
      data-background-waiting={backgroundStatus?.waiting || undefined}
    >
      <div className="turn-live-status-row">
        <i className="run-status-dot" aria-hidden="true" />
        <b className="turn-live-status-label">{label}</b>
        {!Number.isNaN(runStartedAt) && <RunElapsed startedAt={runStartedAt} />}
        {hint && <span className="run-status-hint">{hint}</span>}
        {extensionItems.length > 0 && (
          <button
            type="button"
            className="turn-live-status-toggle"
            aria-expanded={extOpen}
            onClick={() => setExtOpen((open) => !open)}
          >
            {COMPOSER_ATTENTION_COPY.extensionStatus(extensionItems.length)}
            <Icon name={extOpen ? 'chevronUp' : 'chevronDown'} />
          </button>
        )}
      </div>
      {extOpen && extensionItems.length > 0 && (
        <div className="turn-live-status-extension run-status-extension">
          {extensionItems.join(' · ')}
        </div>
      )}
      {traceHealth?.degraded && (
        <div className="turn-trace-degraded">
          <div className="turn-trace-degraded-row">
            <Icon name="alert" className="turn-trace-degraded-icon" />
            <span
              className="run-status-trace-degraded"
              title={COMPOSER_ATTENTION_COPY.traceDegradedTitle}
            >
              {CONVERSATION_COPY.traceDegraded(traceHealth.skippedEvents)}
            </span>
            <button
              type="button"
              className="turn-live-status-toggle"
              aria-expanded={traceDetailOpen}
              onClick={() => setTraceDetailOpen((open) => !open)}
            >
              {traceDetailOpen ? COMPOSER_ATTENTION_COPY.collapse : COMPOSER_ATTENTION_COPY.details}
            </button>
          </div>
          {traceDetailOpen && (
            <p className="turn-trace-degraded-detail">
              {COMPOSER_ATTENTION_COPY.traceDegradedDetail}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
