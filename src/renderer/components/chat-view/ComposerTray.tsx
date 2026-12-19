import { useState } from 'react'
import type { HostQueueState, RestartContinueState } from '../../hooks/useHostQueue'
import type { RemoteQueuedPrompt } from '../../remote-prompt-queue'
import { COMPOSER_ATTENTION_COPY } from '../../constants/composer-attention-copy'
import { Icon } from '../primitives/Icon'
import { HostQueuePanel, type HostQueueActions } from './HostQueuePanel'
import { QueueList } from './QueueList'
import { RestartNoteRow } from './RestartNoteRow'

export interface ComposerTrayProps {
  restartContinue?: RestartContinueState
  hostQueue?: HostQueueState
  hostQueueRelease?: { releasingRunId: string | null; releaseError: string | null; release: (runId: string) => void }
  hostQueueActions?: HostQueueActions
  editingQueuedRunId?: string | null
  onCancelQueuedRunEdit?: () => void
  steerBlockedReason?: string | null
  editBlockedReason?: string | null
  queuedPrompts: readonly RemoteQueuedPrompt[]
  editingQueuedId?: string | null
  movedQueuedId?: string | null
  onEditQueuedPrompt?: (messageId: string) => void
  onSaveQueuedPromptEdit?: (messageId: string, text: string) => void
  onCancelQueuedPromptEdit?: () => void
  onRemoveQueuedPrompt?: (messageId: string) => void
}

function restartVisible(state: RestartContinueState | undefined): boolean {
  if (!state || state.offer === 'idle' || state.offer === 'none') return false
  return !(state.offer === 'unknown' && state.error === null)
}

export function ComposerTray({
  restartContinue,
  hostQueue,
  hostQueueRelease,
  hostQueueActions,
  editingQueuedRunId = null,
  onCancelQueuedRunEdit,
  steerBlockedReason = null,
  editBlockedReason = null,
  queuedPrompts,
  editingQueuedId = null,
  movedQueuedId = null,
  onEditQueuedPrompt,
  onSaveQueuedPromptEdit,
  onCancelQueuedPromptEdit,
  onRemoveQueuedPrompt
}: ComposerTrayProps) {
  const hasRestart = restartVisible(restartContinue)
  const hasHostQueueState = hostQueue !== undefined && hostQueue.status !== 'idle' &&
    (hostQueue.status !== 'ready' || hostQueue.items.length > 0)
  const hasOutbox = queuedPrompts.length > 0

  const hostItems = hostQueue?.status === 'ready' ? hostQueue.items : []
  const heldCount = hostItems.filter((item) => item.held).length
  const editing = editingQueuedRunId !== null || editingQueuedId !== null

  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  if (!hasRestart && !hasHostQueueState && !hasOutbox) return null

  const open = editing ? true : (manualOpen ?? true)

  return (
    <div className="composer-tray" data-open={open ? 'true' : 'false'}>
      <button
        type="button"
        className="composer-tray-bar"
        aria-expanded={open}
        onClick={() => setManualOpen(!open)}
      >
        <Icon name="chevronRight" className="composer-tray-chev" />
        <span className="composer-tray-title">{COMPOSER_ATTENTION_COPY.trayLabel}</span>
        {hostItems.length > 0 && (
          <span className="composer-tray-pill">{COMPOSER_ATTENTION_COPY.trayHostQueue(hostItems.length)}</span>
        )}
        {hostQueue !== undefined && hostQueue.status !== 'idle' && hostQueue.status !== 'ready' && (
          <span className="composer-tray-pill is-warn">{COMPOSER_ATTENTION_COPY.trayHostQueueStatus}</span>
        )}
        {heldCount > 0 && (
          <span className="composer-tray-pill is-warn">{COMPOSER_ATTENTION_COPY.trayHeld(heldCount)}</span>
        )}
        {hasOutbox && (
          <span className="composer-tray-pill is-accent">{COMPOSER_ATTENTION_COPY.trayOutbox(queuedPrompts.length)}</span>
        )}
        {hasRestart && (
          <span className="composer-tray-pill is-warn">{COMPOSER_ATTENTION_COPY.trayRestart}</span>
        )}
      </button>
      {open && (
        <div className="composer-tray-body">
          {restartContinue !== undefined && <RestartNoteRow state={restartContinue} />}
          {hostQueue !== undefined && (
            <HostQueuePanel
              state={hostQueue}
              onRelease={hostQueueRelease?.release}
              releasingRunId={hostQueueRelease?.releasingRunId}
              releaseError={hostQueueRelease?.releaseError}
              actions={hostQueueActions}
              editingRunId={editingQueuedRunId}
              onCancelEdit={onCancelQueuedRunEdit}
              steerBlockedReason={steerBlockedReason}
              editBlockedReason={editBlockedReason}
            />
          )}
          <QueueList
            prompts={queuedPrompts}
            editingMessageId={editingQueuedId}
            movedMessageId={movedQueuedId}
            onEdit={onEditQueuedPrompt}
            onSaveEdit={onSaveQueuedPromptEdit}
            onCancelEdit={onCancelQueuedPromptEdit}
            onRemove={onRemoveQueuedPrompt}
          />
        </div>
      )}
    </div>
  )
}
