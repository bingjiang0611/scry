import { memo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import type { BackgroundWork } from '@shared/background-work'
import type { ConversationSummary } from '@shared/conversation-api'
import { composerDraftKey, type ComposerDraftStore } from '../composer-drafts'
import type { ActivityGroup } from '../sidebar-activity'
import { SIDEBAR_CONVERSATION_COPY as copy, SIDEBAR_SESSION_COPY as sessionCopy } from '../constants/sidebar-copy'
import { useAsyncAction } from '../hooks/useAsyncAction'
import { pointerAnchor, type OverlayAnchor } from '../hooks/useOverlayPosition'
import { conversationRunPresentation, type SidebarRunPresentation } from '../sidebar-run-state'
import { useRunSettled } from '../hooks/useRunSettled'
import { SessionDraftIndicator } from './SessionDraftIndicator'
import { ConversationRenameMenu } from './SessionRename'
import { Icon } from './primitives/Icon'
import { SidebarRunEffects, type SidebarRowMarkerKind } from './SidebarRunEffects'
import { ProviderGlyph } from './ProviderGlyph'

export interface ConversationMenuTargetState {
  trigger: HTMLElement
  anchor?: OverlayAnchor
}

function conversationStatusText({
  deleting,
  deletionComplete,
  blocked,
  presentation,
  runLabel
}: {
  deleting: boolean
  deletionComplete: boolean
  blocked: boolean
  presentation: SidebarRunPresentation
  runLabel?: string
}): string | undefined {
  if (deleting) return deletionComplete ? copy.copiesToVerify : copy.deleting
  if (blocked) return copy.needsCheck
  if (runLabel) return runLabel
  if (presentation.state === 'waiting') return copy.waiting
  if (presentation.state === 'running') return copy.running
  return presentation.outcome
}

/** Managed conversations reuse the session row shell: the button is the row, actions are its sibling. */
export const SidebarConversationRow = memo(function SidebarConversationRow({
  conversation,
  activityGroup,
  active,
  motionKey,
  draftStore,
  unread,
  waitingForAnswer,
  backgroundWork,
  onPick,
  onTogglePin,
  onArchive,
  onRename
}: {
  conversation: ConversationSummary
  activityGroup?: ActivityGroup
  active: boolean
  motionKey?: string
  draftStore?: ComposerDraftStore
  unread: boolean
  waitingForAnswer: boolean
  backgroundWork?: BackgroundWork
  onPick?: (conversation: ConversationSummary) => void
  onTogglePin?: (conversation: ConversationSummary) => Promise<void>
  onArchive?: (conversation: ConversationSummary) => Promise<void>
  onRename?: (conversation: ConversationSummary, title: string) => Promise<void>
}) {
  const [menu, setMenu] = useState<ConversationMenuTargetState | null>(null)
  const action = useAsyncAction<string>()
  const anchorRef = useRef<HTMLButtonElement>(null)
  const pinned = Boolean(conversation.pinnedAt)
  const deleting = Boolean(conversation.deletion)
  const running = Boolean(conversation.activeRunId)
  // The activity list treats deletion, an unaccepted fork and an unresolved delivery as a
  // durable block. `blockedReason` alone is not one: while a run is live it may only say
  // the current request is still being delivered, which is progress.
  const blocked = deleting ||
    (conversation.fork !== undefined && conversation.fork.status !== 'accepted') ||
    (!running && conversation.blockedReason !== undefined)
  const presentation = conversationRunPresentation({
    activeRun: running,
    waitingForAnswer,
    backgroundWork,
    lastRunOutcome: conversation.lastRunOutcome,
    unread,
    blocked
  })
  const settle = useRunSettled({ presentation, runKey: conversation.turnCount, blocked })
  const { live } = settle
  const { lastTurn, activeRunId } = conversation
  const provider = !activeRunId || activeRunId === lastTurn?.runId ? lastTurn?.providerId : undefined
  const unreadMark = unread && <span className="sb-unread" role="status" aria-label={sessionCopy.unread} title={sessionCopy.unread} />
  const statusText = conversationStatusText({
    deleting,
    deletionComplete: conversation.deletion?.status === 'complete',
    blocked,
    presentation,
    runLabel: settle.label
  })
  const waiting = waitingForAnswer || presentation.state === 'waiting'
  const settling = settle.phase === 'settling' && presentation.state === 'completed'
  const marker: SidebarRowMarkerKind = deleting || blocked || waiting ? 'attention' : activityGroup ?? (
    settling
      ? 'completed'
      : running || (live && presentation.state === 'running')
        ? 'working'
        : unread ? 'updates' : 'none'
  )
  // 删档会把行从侧栏移除，删除中不允许再改元数据。存档只写元数据，运行中的对话由
  // 宿主先停止本轮运行；受阻或投递结果未知的对话同样可存档。
  const canRename = Boolean(onRename) && !deleting
  const canPin = Boolean(onTogglePin) && !deleting
  const canArchive = Boolean(onArchive) && !deleting
  const busy = action.pending !== null
  const openMenu = (event: ReactMouseEvent<HTMLButtonElement>): void => {
    event.preventDefault()
    event.stopPropagation()
    const trigger = anchorRef.current ?? event.currentTarget
    const context = event.type === 'contextmenu' && (event.clientX !== 0 || event.clientY !== 0)
    setMenu({ trigger, anchor: context ? pointerAnchor(event.clientX, event.clientY, trigger) : trigger })
  }
  return <div
    className="sb-sess-row"
    data-motion-key={motionKey}
    data-live={live ? 'true' : undefined}
    data-active={active ? 'true' : undefined}
    data-run-state={presentation.state}
    data-settled={settle.phase === 'settling' ? 'true' : undefined}
  >
    <button
      ref={anchorRef}
      type="button"
      className={`sb-sess${active ? ' active' : ''}${running ? ' running' : ''}${waitingForAnswer ? ' waiting-answer' : ''}${unread ? ' unread' : ''}`}
      data-conversation-id={conversation.id}
      aria-current={active ? 'true' : undefined}
      onContextMenu={canRename ? openMenu : undefined}
      onClick={() => onPick?.(conversation)}
    >
      <SidebarRunEffects kind={marker} done={settle.done} />
      <span className="sb-session-main">
        {draftStore && <SessionDraftIndicator store={draftStore} draftKey={composerDraftKey({ providerId: 'conversation', cwd: conversation.cwd, sessionId: conversation.id })} />}
        <span className="sb-sesstext" title={conversation.cwd}>{conversation.title}</span>
      </span>
      <span className="sb-session-meta">
        {provider && <ProviderGlyph className="sb-provider" provider={provider} label={sessionCopy.providers[provider]} />}
        {statusText && (deleting || blocked || presentation.outcome)
          ? <span className="sb-run-outcome" data-run-state={presentation.state} role="status" title={statusText}>{statusText}</span>
          : statusText
            ? <span className="sb-run-state sb-sr-only" data-run-state={presentation.state} role="status">{statusText}</span>
            : null}
        {unreadMark}
      </span>
    </button>
    {(onTogglePin || onArchive || onRename) && <span className="sb-sess-acts">
      {canRename && <button type="button" className="sb-act" aria-haspopup="menu"
        data-conversation-act="menu" data-conversation-action-for={conversation.id}
        title={copy.actions} aria-label={copy.conversationActions(conversation.title)}
        onClick={openMenu}>{copy.moreGlyph}</button>}
      {onTogglePin && <button
        type="button"
        className={`sb-act ${pinned ? 'on' : ''}`}
        data-conversation-act="pin" data-conversation-action-for={conversation.id}
        title={pinned ? copy.unpin : copy.pin}
        aria-label={copy.pinConversation(conversation.title, pinned)}
        aria-pressed={pinned}
        disabled={!canPin || busy}
        onClick={() => { if (canPin && !busy) action.run('pin', () => onTogglePin(conversation)) }}
      >
        <Icon name="pin" />
      </button>}
      {onArchive && <button
        type="button"
        className="sb-act"
        data-conversation-act="archive" data-conversation-action-for={conversation.id}
        title={copy.archive}
        aria-label={copy.archiveConversation(conversation.title)}
        disabled={!canArchive || busy}
        onClick={() => { if (canArchive && !busy) action.run('archive', () => onArchive(conversation)) }}
      >
        <Icon name="archive" />
      </button>}
    </span>}
    {action.error && (
      <div className="sb-sess-save-error motion-grow" role="alert">
        <span>{action.error.text}</span>
        <button type="button" onClick={action.retry}>重试</button>
      </div>
    )}
    {menu && onRename && <ConversationRenameMenu target={{ conversation, trigger: menu.trigger, anchor: menu.anchor }}
      onRename={onRename} onClose={() => {
        const trigger = menu.trigger
        setMenu(null)
        window.requestAnimationFrame(() => { if (trigger.isConnected) trigger.focus() })
      }} />}
  </div>
})
