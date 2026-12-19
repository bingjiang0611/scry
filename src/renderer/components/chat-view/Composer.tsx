import { useEffect, useMemo, useRef, useState } from 'react'
import type { ChatViewProps } from './types'
import type { RemoteQueuedPrompt } from '../../remote-prompt-queue'
import { Icon } from '../primitives/Icon'
import { EmptyState } from '../primitives/EmptyState'
import { WorkdirPicker } from '../WorkdirPicker'
import { QueueList } from './QueueList'
import { HostQueuePanel } from './HostQueuePanel'
import { RestartNoteRow } from './RestartNoteRow'
import { ComposerInput } from './ComposerInput'
import { ComposerControls } from './ComposerControls'
import { providerHasEnded, runStopStatus } from '../../run-stop-status'
import { latestBackgroundWork } from '@shared/background-work'
import { backgroundWorkStatus, pendingQuestionStatus } from '../../background-work-status'
import { RUN_STOP_COPY, SESSION_EMPTY_COPY, SLASH_COMMAND_COPY } from '../../constants/copy'
import { CONVERSATION_COPY } from '../../constants/conversation-copy'
import { workspaceCopy } from '../../constants/workspace-copy'
import { RunElapsed } from './RunElapsed'
import { filterSlashCommands, composerPromptHistory } from './composer-utils'
import { modelPickerOptions } from '../model-picker-options'
import { HOST_QUEUE_COPY } from '../../constants/host-queue-copy'
import { QUEUE_COPY } from '../../constants/queue-copy'

const EMPTY_QUEUE: readonly RemoteQueuedPrompt[] = []

export function Composer({
  turns, textareaRef, cwd, recent, agents, selectedAgentId, agentLocked = false,
  hasSelectedSession = false,
  runControls, runControlCatalog, runControlsLoading = false, runControlsReason = null, input, composerScopeKey,
  sendBlockedReason = null, showSendBlockedReason = false, composerError = null, detectionIssue = null, detectionRetrying = false, onRetryDetection,
  submitting = false, sessionLoading = false, sessionCacheVisible = false, sessionEvidenceGap = null, busy,
  queueWhileBusy = true, hostQueue, hostQueueRelease, hostQueueActions, restartContinue, draftAttachments, queuedPrompts = EMPTY_QUEUE,
  editingQueuedRunId = null, editingQueuedId = null, movedQueuedId = null, onCancelQueuedRunEdit, steerBlockedReason = null,
  onEditQueuedPrompt, onCancelQueuedPromptEdit, slashOpen: slashRequested, slashLoading, slashCmds, slashReason = null,
  slashSel, pendingQuestions = [], stopStates = {}, stopRequest, traceHealth,
  onInput, onChooseFolder, onUnbindProject = () => {}, onPickRecent, onRemoveRecent, onRetrySlash, onPickSlash,
  onSlashSel, onHideSlash, onSend, onStop, onPasteImages, onPasteClipboardImage, onRemoveDraftAttachment,
  onRemoveQueuedPrompt, onSelectAgent, onAddPiAgent, onRemovePiAgent, onRunModel, onRunEffort, onPermissionMode,
  onRescan, agentsScanning, agentsScanFailed, unavailableAgentIds, agentScopeLabel, renderLocationPicker, remoteHost, composerNotice = null, workspaceContext, workspaceSendLabel, workspaceSetup = null,
  onOpenRunControls, centeredNewSession = false
}: Omit<ChatViewProps, 'selectedId' | 'scrollRef' | 'onSelect' | 'onOpenDiff' | 'onForkTurn' | 'forkableRunIds' | 'onOpenFile' | 'onAnswerQuestion' | 'focusedTurnRunId' | 'scrollNavigation' | 'onTurnRef' | 'historyWindow'> & { centeredNewSession?: boolean }) {
  const remote = remoteHost != null
  const workspaceSetupActive = workspaceSetup != null
  const sessionOwnerLoading = sessionLoading || sessionCacheVisible
  const resettingNewConversation = sessionLoading && !hasSelectedSession
  const showWorkdirPicker = !cwd || (turns.length === 0 && !workspaceSetupActive && (!agentLocked || resettingNewConversation) && !busy && !submitting && (!sessionOwnerLoading || resettingNewConversation) && !sessionEvidenceGap)
  const slashMatches = filterSlashCommands(input, slashCmds)
  const slashMenuRef = useRef<HTMLDivElement>(null)
  const [composerMenu, setComposerMenu] = useState<'workdir' | 'agent' | 'modelEffort' | 'plus' | null>(null)
  const promptHistory = useMemo(() => composerPromptHistory(turns, queuedPrompts), [turns, queuedPrompts])
  // D1: the Mac App edits an entry of the host's queue; the desktop-remote surface edits its own
  // outbox entry. Only one of the two exists on a given surface, so the hint names the right one.
  const hostQueueEditing = hostQueue !== undefined
  const editingQueuedIndex = hostQueueEditing
    ? (hostQueue.status === 'ready' && editingQueuedRunId !== null
      ? hostQueue.items.findIndex((item) => item.runId === editingQueuedRunId)
      : -1)
    : (editingQueuedId == null ? -1 : queuedPrompts.findIndex((prompt) => prompt.messageId === editingQueuedId))
  const editBlockedReason = hostQueueEditing && (input.trim().length > 0 || draftAttachments.length > 0)
    ? QUEUE_COPY.editTitleDraft
    : null
  const editingHint = editingQueuedIndex < 0
    ? null
    : (hostQueueEditing
      ? HOST_QUEUE_COPY.editingHint(editingQueuedIndex + 1)
      : QUEUE_COPY.editingHint(editingQueuedIndex + 1))
  const promptHistoryRef = useRef<{ scopeKey?: string; history: string[]; position: number } | null>(null)
  const historyNavigation = promptHistoryRef.current?.scopeKey === composerScopeKey &&
    promptHistoryRef.current?.history[promptHistoryRef.current.position] === input
    ? promptHistoryRef.current : null
  const slashOpen = slashRequested && !historyNavigation
  const resetPromptHistory = (): void => {
    promptHistoryRef.current = null
  }
  const modelValue = runControls.model
    ? JSON.stringify([runControls.model.providerId ?? null, runControls.model.id])
    : ''
  const selectedModel = runControlCatalog.models.find(
    (option) => JSON.stringify([option.model.providerId ?? null, option.model.id]) === modelValue
  )
  const modelOptions = useMemo(
    () => modelPickerOptions(runControlCatalog.models, runControlsReason, runControlsLoading),
    [runControlCatalog.models, runControlsReason, runControlsLoading]
  )
  const effortOptions = [
    { value: '', label: '默认', description: '使用模型默认推理强度' },
    ...(selectedModel?.efforts ?? []).map((option) => ({
      value: option.id,
      label: option.label,
      description: option.description
    }))
  ]
  const permissionOptions = [
    ...(!runControlCatalog.permissions.some((option) => option.id === runControls.permissionMode)
      ? [{
          value: runControls.permissionMode,
          label: '请选择权限',
          description: '当前 Provider 需要你明确选择一个受支持的权限模式',
          disabled: true
        }]
      : []),
    ...runControlCatalog.permissions.map((option) => ({
      value: option.id,
      label: option.label,
      description: option.description
    }))
  ]
  const queueing = busy && queueWhileBusy && !workspaceSetupActive
  const sendActionLabel = workspaceSetupActive ? workspaceCopy.creatingWorktree : submitting ? workspaceCopy.starting : queueing ? workspaceCopy.queue : workspaceSendLabel ?? workspaceCopy.send
  const hasDraft = input.trim().length > 0 || draftAttachments.length > 0
  const composerStatus = composerError ?? (showSendBlockedReason ? sendBlockedReason : detectionIssue ?? (hasDraft ? sendBlockedReason : null))

  const inFlightTurn = turns.find((turn) => !turn.done && !turn.error)
  const stopStatus = runStopStatus(
    inFlightTurn ? stopStates[inFlightTurn.runId] : undefined,
    inFlightTurn != null && providerHasEnded(inFlightTurn.items),
    inFlightTurn && stopRequest?.runId === inFlightTurn.runId ? stopRequest : undefined,
    queueWhileBusy
  )
  const busyTurn = busy ? inFlightTurn : undefined
  const busyQuestionCount = busyTurn ? pendingQuestions.filter((question) => question.runId === busyTurn.runId).length : 0
  const backgroundStatus = stopStatus.tone === 'running'
    ? pendingQuestionStatus(busyQuestionCount) ?? (busyTurn ? backgroundWorkStatus(latestBackgroundWork(busyTurn.items)) : undefined)
    : undefined
  const extensionUi = busyTurn ? latestBackgroundWork(busyTurn.items)?.ui : undefined
  const runStartedAt = busyTurn?.items[0]?.ts != null ? Date.parse(busyTurn.items[0].ts) : Number.NaN

  useEffect(() => {
    if (!slashOpen) return
    const dismissOnOutsidePointer = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (slashMenuRef.current?.contains(target) || textareaRef.current?.contains(target)) return
      onHideSlash()
    }
    document.addEventListener('pointerdown', dismissOnOutsidePointer, true)
    return () => document.removeEventListener('pointerdown', dismissOnOutsidePointer, true)
  }, [onHideSlash, slashOpen, textareaRef])

  const isNewDraft = turns.length === 0 && !hasSelectedSession && !workspaceSetupActive && !busy && !submitting && !sessionEvidenceGap
  const composerLayout = isNewDraft ? 'card' : 'pill'
  const composerExpanded = composerLayout === 'pill' && (
    input.includes('\n') ||
    input.length > 36 ||
    draftAttachments.length > 0 ||
    editingHint !== null ||
    composerNotice !== null ||
    composerStatus !== null ||
    restartContinue !== undefined ||
    (hostQueue !== undefined && hostQueue.status === 'ready' && hostQueue.items.length > 0) ||
    queuedPrompts.length > 0
  )

  return (
      <>
      {centeredNewSession && (
        <h1 className="composer-new-heading">{SESSION_EMPTY_COPY.centeredHeading}</h1>
      )}
      <div className="composer runtime-composer" data-overlay-band="bottom" data-centered={centeredNewSession ? 'true' : undefined}>
        {showWorkdirPicker && (
          <div className="composer-context" role="group" aria-label="会话上下文">
            {renderLocationPicker ? renderLocationPicker({
              open: composerMenu === 'workdir',
              onOpenChange: (open) => setComposerMenu(open ? 'workdir' : null)
            }) : (
              <WorkdirPicker
                cwd={cwd}
                recent={recent}
                onChoose={onChooseFolder}
                onUnbind={onUnbindProject}
                onPick={onPickRecent}
                onRemove={onRemoveRecent}
                open={composerMenu === 'workdir'}
                onOpenChange={(open) => setComposerMenu(open ? 'workdir' : null)}
              />
            )}
            {workspaceContext}
          </div>
        )}
        {busy && !workspaceSetupActive && (
          <div className="run-status" role="status" aria-live="polite" data-stop-tone={stopStatus.tone} data-background-waiting={backgroundStatus?.waiting || undefined}>
            <span className="run-status-left">
              <i className="run-status-dot" aria-hidden="true" />
              <b>{backgroundStatus?.label ?? stopStatus.label}</b>
              <span className="run-status-hint">{backgroundStatus?.hint ?? stopStatus.hint}</span>
              {extensionUi && (extensionUi.statuses.length > 0 || extensionUi.widgets.length > 0) &&
                <span className="run-status-extension">
                  {[...extensionUi.statuses.map((status) => status.text), ...extensionUi.widgets.flatMap((widget) => widget.lines)].join(' · ')}
                </span>}
            </span>
            <span className="run-status-meta">
              {traceHealth?.degraded && (
                <span
                  className="run-status-trace-degraded"
                  title="实时视图为了保持界面可用而暂停镜像最新事件；本轮完整证据仍在 runState 与本机归档里，收口后会自动对齐"
                >
                  {CONVERSATION_COPY.traceDegraded(traceHealth.skippedEvents)}
                </span>
              )}
              {!Number.isNaN(runStartedAt) && <RunElapsed startedAt={runStartedAt} />}
              <button type="button" className="stop run-status-stop" onClick={onStop} disabled={stopStatus.providerSettled}
                aria-busy={stopStatus.label === RUN_STOP_COPY.requesting.label}>
                <Icon name="square" /> 停止本轮
              </button>
            </span>
          </div>
        )}
        <div
          className="composer-shell evidence-composer-shell"
          data-composer-layout={composerLayout}
          data-expanded={composerExpanded ? 'true' : undefined}
        >
        {slashOpen && (
          <div className="slash-menu" ref={slashMenuRef}>
            <div className="slash-head">
              <span>{SLASH_COMMAND_COPY.heading(remoteHost, slashLoading)}</span>
              {!slashLoading && (remote || slashCmds.length === 0) && (
                <button className="slash-retry" onClick={onRetrySlash} title={SLASH_COMMAND_COPY.refreshTitle(remoteHost)}>
                  <Icon name="refresh" /> {remote ? SLASH_COMMAND_COPY.refresh : SLASH_COMMAND_COPY.retry}
                </button>
              )}
            </div>
            <div className="slash-list" key={input}>
              {slashMatches.map((cmd, index) => (
                <button
                  key={cmd.name}
                  className={`slash-item ${index === slashSel ? 'sel' : ''}`}
                  ref={index === slashSel ? (el) => el?.scrollIntoView({ block: 'nearest' }) : undefined}
                  onMouseEnter={() => onSlashSel(index)}
                  onClick={() => onPickSlash(cmd)}
                >
                  <span className="slash-name">{cmd.name}</span>
                  {cmd.argumentHint && <span className="slash-arg">{cmd.argumentHint}</span>}
                  <span className="slash-desc">{cmd.description}</span>
                </button>
              ))}
              {!slashLoading && slashMatches.length === 0 && (
                <EmptyState size="menu" className="slash-empty" announcement={slashCmds.length ? 'polite' : undefined}
                  title={slashCmds.length === 0 ? slashReason ?? SLASH_COMMAND_COPY.empty : SLASH_COMMAND_COPY.queryEmpty(input)} />
              )}
            </div>
          </div>
        )}
        {restartContinue !== undefined && <RestartNoteRow state={restartContinue} />}
        {hostQueue !== undefined && (
          <HostQueuePanel state={hostQueue} onRelease={hostQueueRelease?.release}
            releasingRunId={hostQueueRelease?.releasingRunId} releaseError={hostQueueRelease?.releaseError}
            actions={hostQueueActions} editingRunId={editingQueuedRunId} onCancelEdit={onCancelQueuedRunEdit}
            steerBlockedReason={steerBlockedReason} editBlockedReason={editBlockedReason} />
        )}
        <QueueList prompts={queuedPrompts} editingMessageId={editingQueuedId} movedMessageId={movedQueuedId}
          onEdit={onEditQueuedPrompt} onCancelEdit={onCancelQueuedPromptEdit} onRemove={onRemoveQueuedPrompt} />
        <ComposerInput
          textareaRef={textareaRef}
          input={input} draftAttachments={draftAttachments}
          composerNotice={composerNotice}
          onCancelQueuedPromptEdit={onCancelQueuedRunEdit ?? onCancelQueuedPromptEdit} onInput={onInput}
          onPasteImages={onPasteImages} onPasteClipboardImage={onPasteClipboardImage}
          onRemoveDraftAttachment={onRemoveDraftAttachment} onRetryDetection={onRetryDetection}
          detectionRetrying={detectionRetrying}
          sendBlockedReason={sendBlockedReason} composerStatus={composerStatus} composerError={composerError}
          detectionIssue={detectionIssue} sessionLoading={sessionOwnerLoading}
          editingQueuedIndex={editingQueuedIndex} editingHint={editingHint}
          resetPromptHistory={resetPromptHistory} onSend={onSend} slashOpen={slashOpen}
          slashMatches={slashMatches} slashSel={slashSel} promptHistory={promptHistory}
          historyNavigation={historyNavigation} promptHistoryRef={promptHistoryRef}
          composerScopeKey={composerScopeKey} onHideSlash={onHideSlash} onSlashSel={onSlashSel}
          onPickSlash={onPickSlash} workspaceSetupActive={workspaceSetupActive}
        />
        <ComposerControls
          agents={agents} selectedAgentId={selectedAgentId} onSelectAgent={onSelectAgent}
          onAddPiAgent={onAddPiAgent} onRemovePiAgent={onRemovePiAgent} onRescan={onRescan} agentsScanning={agentsScanning} agentsScanFailed={agentsScanFailed}
          unavailableAgentIds={unavailableAgentIds} agentScopeLabel={agentScopeLabel} agentLocked={agentLocked}
          runControls={runControls} onRunModel={onRunModel} onRunEffort={onRunEffort}
          onPermissionMode={onPermissionMode} composerMenu={composerMenu} setComposerMenu={setComposerMenu}
          onOpenRunControls={onOpenRunControls}
          modelValue={modelValue} modelOptions={modelOptions} effortOptions={effortOptions}
          permissionOptions={permissionOptions} loading={runControlsLoading}
          composerStatus={composerStatus} submitting={submitting || workspaceSetupActive} sessionLoading={sessionOwnerLoading}
          input={input} draftAttachments={draftAttachments} sendBlockedReason={sendBlockedReason}
          sendActionLabel={sendActionLabel} queueing={queueing} resetPromptHistory={resetPromptHistory}
          onSend={onSend} runControlCatalog={runControlCatalog}
          compactPermission={!isNewDraft}
          busy={busy && !workspaceSetupActive}
          stopSettled={stopStatus.providerSettled}
          stopRequesting={stopStatus.label === RUN_STOP_COPY.requesting.label}
          onStop={onStop}
          textareaRef={textareaRef} onInput={onInput}
          onPasteImages={onPasteImages} onPasteClipboardImage={onPasteClipboardImage}
        />
        </div>
        {!showWorkdirPicker && workspaceContext}
        </div>
      </>
  )
}
