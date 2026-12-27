import { EmptyState } from './primitives/EmptyState'
import { WORKBENCH_EMPTY_COPY } from '../constants/copy'
import { REMOTE_SESSION_COPY } from '../constants/remote-copy'
import { lazy, Suspense } from 'react'
import { providerIdForAgentId, runtimeProviderForAgentId, type AgentModelRef, type AgentPermissionMode } from '@shared/runtime'
import { createPortal } from 'react-dom'
import { ARTIFACT_COPY } from '../constants/artifact-copy'
import { RightSurfacePanel } from './RightSurfacePanel'
import { OverviewPanel } from './OverviewPanel'
import { WorkspacePanel, workspaceOpsHostLabel, workspaceReferenceToken } from './WorkspacePanel'
import { SourceControlPanel } from './SourceControlPanel'
import { AgentsSurface } from './AgentsSurface'
import { TurnDiffReviewPanel } from './TurnDiffReviewPanel'
import { clipboardAttachmentToDraft, fileToDraftAttachment, type ComposerDraftAttachment } from '../composer-drafts'
import { TERMINAL_EMPTY_COPY } from '../constants/copy'
import { QUEUE_COPY } from '../constants/queue-copy'
import { DelayedSkeletonRows } from './primitives/Skeleton'
import { refreshRemoteCatalog } from '../remote-catalog-store'
import { useRemoteHostQueue } from '../hooks/useRemoteHostQueue'
import { ChatView } from './ChatView'
import { Button } from './primitives/Button'
import { Notice } from './primitives/Notice'
import { ProjectChatSummary } from './ProjectChatSummary'
import { REMOTE_PROJECT_CHAT_COPY } from '../constants/remote-project-chat-copy'
import { PROJECT_CHAT_COPY } from '../constants/project-chat-copy'
import { defaultOption, desktopProviderKey, RemoteFiles } from './DesktopRemote'
import { writeRemoteProviderKey } from '../remote-run-controls'
import { REMOTE_ACCESS_COPY as copy } from '../constants/copy'
import './desktop-remote.css'
import './remote-location.css'
import type { FoundationState } from './RemoteChatFoundation'
import type { ControlsState } from './RemoteChatControls'
import type { PresentationState } from './RemoteChatPresentation'
import type { ExecutionState } from './RemoteChatExecution'
import type { RemoteChatProps } from './RemoteChat'
import { errorText, remoteAgentId, remoteControlsValid } from './RemoteChatShared'
import { WorkspaceContext, workspaceSelectionAttentionItems } from './WorkspacePicker'
import type { WorkspaceSelectionController } from '../hooks/useWorkspaceSelection'

const TerminalSurface = lazy(() => import('./TerminalSurface').then((module) => ({ default: module.TerminalSurface })))


export type RemoteChatViewProps = FoundationState & ControlsState & PresentationState & ExecutionState & RemoteChatProps & {
  workspaceSelection: WorkspaceSelectionController
}

export function RemoteChatView(props: RemoteChatViewProps) {
  const { api, workbench, fileRequest, setFileRequest, setWorkspaceDirty, dispatchSurface, connected, host, catalog, setProviderSelection, sessionId, setSessionId, controls, providerControlsError, setProviderControlsRevision, selected, setSelected, historyEvidence, historyLoading, historyOlderLoading, visibleRun: activeRun, setError, pollFresh, submitting, generation, provider, providerId, context, draftKey, input, draftAttachments, releaseAttachments, updateDraft, queueKey, queue, editingMessageId, setEditingMessageId, movedMessageId, setMovedMessageId, slashCmds, slashReason, slashLoading, setSlashRevision, slashSel, setSlashSel, setSlashHidden, slashOpen, controlProvider, updateControls, runControlCatalog, validPermissionMode, displayTurns, chatNavigation, openTurnInChat, runActive, controlRunId, sessionArchived, sendBlockedReason, submit, stop, answer, loadOlderHistory, agents, unavailableAgentIds, selectedAgentId, notice, diffReview, workspaceAvailable, upgradeWorkbench, connectionId, cwd, queueStore, onDraftInput, scrollRef, textareaRef, renderLocationPicker, onSessionAdopted, surface, workspaceSelection, workspaceSetup } = props
  // D1: the queue panel shows the host's queue, read over the runs the host already publishes. It is
  // read-only here: releasing or reordering an entry is the host owner's decision.
  const project = props.project
  const visibleSelection = project && selected && !displayTurns.some(turn =>
    turn.runId === selected.runId && turn.items.includes(selected)) ? null : selected
  const selectProjectTask = (task?: import('@shared/project-chat').ProjectChatTask) => {
    if (props.workspaceDirty && !window.confirm(copy.discardWorkspaceChanges)) return
    surface.onDirtyChange?.(false)
    project?.select(task)
  }
  const historyId = project?.target.conversationId ?? sessionId
  const hostQueue = useRemoteHostQueue(connectionId, context, connected && Boolean(historyId))
  const waitingForRun = Boolean(historyId && connected && !props.pollError && !props.catalogEntry?.error &&
    (!pollFresh || props.foreignRun || props.currentRunStatus?.state === 'dispatched' || props.currentRunStatus?.state === 'recorded'))
  const historyFailed = Boolean(historyId && displayTurns.length === 0 && props.historyError !== null && (!waitingForRun || historyLoading))
  const archiveUnavailable = Boolean(sessionId && historyEvidence?.status === 'unavailable' && displayTurns.length === 0 &&
    pollFresh && !waitingForRun)
  return (
    <>
      {project && (project.task
        ? <Notice role="status" size="sm" action={<Button size="sm" onClick={() => selectProjectTask()}>{REMOTE_PROJECT_CHAT_COPY.back}</Button>}>
            {project.error ?? project.task.title}
          </Notice>
        : <ProjectChatSummary snapshot={project.snapshot} providerId={providerIdForAgentId(providerId) ?? undefined}
            onOpenTask={selectProjectTask} onRefresh={project.refresh} error={project.error} />)}
      {project && historyEvidence?.partial && <Notice role="status" tone="warn" size="sm">{REMOTE_PROJECT_CHAT_COPY.partial}</Notice>}
      <ChatView
        turns={displayTurns}
        selectedId={visibleSelection?.id ?? null}
        scrollRef={scrollRef}
        focusedTurnRunId={chatNavigation.focusedTurnRunId}
        textareaRef={textareaRef}
        cwd={cwd}
        workspaceRoots={[cwd]}
        recent={[]}
        agents={agents}
        selectedAgentId={selectedAgentId}
        agentLocked={Boolean(sessionId || props.owner?.providerId) || runActive || submitting}
        hasSelectedSession={Boolean(historyId)}
        emptyState={project && !project.task && historyEvidence?.status === 'available' && !waitingForRun ? PROJECT_CHAT_COPY.empty : undefined}
        runControls={controls}
        runControlCatalog={runControlCatalog}
        runControlsReason={provider && runControlCatalog.models.length === 0 ? `${host} 未提供模型列表；使用 Provider 默认模型` : null}
        input={input}
        composerScopeKey={draftKey}
        sendBlockedReason={workspaceSelection.blockedReason ?? sendBlockedReason}
        submitting={submitting}
        sessionLoading={historyLoading && displayTurns.length === 0 && !runActive}
        transcriptPending={historyLoading || waitingForRun}
        sessionEvidenceGap={historyFailed
          ? { status: 'error', title: REMOTE_SESSION_COPY.readHistoryFailed(props.catalogSession?.label),
              detail: REMOTE_SESSION_COPY.readHistoryFailedDetail(host),
              retry: connected && props.catalogReady && (providerId || project) ? () => {
                props.preparedHistoryContext.current = undefined
                props.setHistoryRevision(revision => revision + 1)
              } : undefined,
              retrying: historyLoading }
          : archiveUnavailable
            ? { status: 'unavailable', detail: historyEvidence?.reason ?? `${host} 未提供这条会话的归档` }
            : null}
        busy={!project?.error && pollFresh && runActive && Boolean(controlRunId)}
        draftAttachments={draftAttachments}
        queuedPrompts={queue.prompts}
        hostQueue={hostQueue}
        editingQueuedId={editingMessageId} movedQueuedId={movedMessageId}
        onEditQueuedPrompt={(messageId) => {
          const prompt = queue.prompts.find(candidate => candidate.messageId === messageId)
          if (!prompt) return
          if (queue.claimed === messageId) { setError(QUEUE_COPY.editClaimed); return }
          setError(null)
          setEditingMessageId(messageId)
          setMovedMessageId(null)
          updateDraft(draftKey, () => ({ input: prompt.text, attachments: [] }))
          window.setTimeout(() => textareaRef.current?.focus(), 0)
        }}
        onSaveQueuedPromptEdit={(messageId, text) => {
          const prompt = queue.prompts.find(candidate => candidate.messageId === messageId)
          if (!prompt) return
          if (queue.claimed === messageId) { setError(QUEUE_COPY.editClaimed); return }
          setError(null)
          const moved = queueStore.enqueueEdited(queueKey, connectionId, messageId, { ...prompt.submission, prompt: text })
          setMovedMessageId(moved?.messageId ?? null)
        }}
        onCancelQueuedPromptEdit={() => {
          setEditingMessageId(null)
          updateDraft(draftKey, () => ({ input: '', attachments: [] }))
          window.setTimeout(() => textareaRef.current?.focus(), 0)
        }}
        queueWhileBusy
        slashOpen={slashOpen}
        slashLoading={slashLoading}
        slashCmds={slashCmds}
        slashReason={slashReason}
        slashSel={slashSel}
        pendingQuestions={project?.error ? undefined : activeRun?.pendingQuestions}
        historyWindow={historyEvidence?.hasOlder && (historyEvidence.detailCursor !== undefined || historyEvidence.before !== undefined) && historyId
          ? { sessionId: historyId, offset: 0, totalTurns: displayTurns.length, hasOlder: true, completeness: 'partial' }
          : null}
        historyOlderLoading={historyOlderLoading}
        onLoadOlderTurns={connected ? () => { void loadOlderHistory() } : undefined}
        onSelect={setSelected}
        onForkTurn={!project && catalog?.sessionFork && provider?.forkSession && connected && !sessionArchived ? async (turn) => {
          const id = providerIdForAgentId(provider.id)
          const boundary = turn.forkTurnId ?? turn.providerTurnId
          if (!sessionId || !turn.providerTurnId || !boundary) throw new Error(REMOTE_SESSION_COPY.forkBoundaryMissing)
          if (!id) throw new Error(REMOTE_SESSION_COPY.forkUnsupported)
          const sourceGeneration = generation.current
          const forked = await api.forkSession(connectionId, {
            providerId: id, agentProfileId: provider.agentProfileId, cwd, sourceSessionId: sessionId,
            sourceRunId: turn.runId, sourceProviderTurnId: turn.providerTurnId, sourceForkTurnId: boundary,
            model: controls.model, permissionMode: validPermissionMode as AgentPermissionMode | undefined
          }).catch(reason => { throw new Error(errorText(reason)) })
          await refreshRemoteCatalog(connectionId)
          if (generation.current !== sourceGeneration) return
          setSessionId(forked.externalSessionId)
          onSessionAdopted(forked.externalSessionId, provider)
        } : undefined}
        onOpenDiff={() => dispatchSurface({ type: 'open', kind: 'diff' })}
        onOpenFile={(target) => {
          setFileRequest({ ...target, id: Date.now() })
          dispatchSurface({ type: 'open', kind: 'files' })
        }}
        onAnswerQuestion={answer}
        onInput={(value) => { setSlashHidden(false); onDraftInput(draftKey, value) }}
        onChooseFolder={() => {}}
        onPickRecent={() => {}}
        onRemoveRecent={() => {}}
        onRetrySlash={() => setSlashRevision(revision => revision + 1)}
        onPickSlash={(cmd) => {
          onDraftInput(draftKey, `/${cmd.name.replace(/^\/+/, '')} `)
          setSlashHidden(true)
          textareaRef.current?.focus()
        }}
        onSlashSel={setSlashSel}
        onHideSlash={() => setSlashHidden(true)}
        onSend={() => { void submit() }}
        onStop={() => { void stop() }}
        onPasteImages={(files) => {
          void Promise.all(files.map((file, index) => fileToDraftAttachment(file, index))).then((next) => {
            const attachments = next.filter((attachment): attachment is ComposerDraftAttachment => attachment != null)
            if (attachments.length) updateDraft(draftKey, (draft) => ({ ...draft, attachments: [...draft.attachments, ...attachments] }))
          }).catch((reason) => setError(errorText(reason)))
        }}
        onPasteClipboardImage={() => {
          void window.scry.clipboardImage().then((attachment) => {
            if (attachment) updateDraft(draftKey, (draft) => ({ ...draft, attachments: [...draft.attachments, clipboardAttachmentToDraft(attachment)] }))
          }).catch((reason) => setError(errorText(reason)))
        }}
        onRemoveDraftAttachment={(id) => {
          const removed = draftAttachments.filter(attachment => attachment.id === id)
          updateDraft(draftKey, (draft) => ({ ...draft, attachments: draft.attachments.filter(attachment => attachment.id !== id) }))
          releaseAttachments(removed)
        }}
        onRemoveQueuedPrompt={(messageId) => {
          if (queue.writeUnknown && queue.claimed === messageId) setError(null)
          queueStore.remove(queueKey, messageId)
        }}
        onSelectAgent={(agentId) => {
          const next = catalog?.providers.find((item) => remoteAgentId(item) === agentId)
          if (next?.available) {
            const key = desktopProviderKey(next)
            setProviderSelection(key)
            writeRemoteProviderKey(connectionId, key)
          }
        }}
        unavailableAgentIds={unavailableAgentIds}
        agentScopeLabel={`${host} 上的 Agent`}
        onRunModel={(model: AgentModelRef | undefined) => {
          const option = controlProvider?.models?.find((item) => item.id === model?.id && (item.providerId ?? '') === (model?.providerId ?? ''))
          updateControls({ ...controls, model, effort: defaultOption(option?.efforts ?? controlProvider?.efforts) })
        }}
        onRunEffort={(effort) => updateControls({ ...controls, effort })}
        onPermissionMode={(permissionMode) => updateControls({ ...controls, permissionMode })}
        workspaceContext={!project && catalog?.managedWorktrees === 1 && !sessionId
          ? <WorkspaceContext controller={workspaceSelection} cwd={cwd} />
          : undefined}
        attentionItems={!project && catalog?.managedWorktrees === 1 && !sessionId
          ? workspaceSelectionAttentionItems(workspaceSelection)
          : undefined}
        workspaceSendLabel={workspaceSelection.sendLabel}
        workspaceSetup={workspaceSetup}
        renderLocationPicker={renderLocationPicker}
        remoteHost={host}
        composerNotice={notice ?? (providerControlsError || (controlProvider && !controlProvider.available)
          ? { tone: 'blocked', text: copy.providerControlsUnavailable(host), action: { label: copy.retryProviderControls, onClick: () => setProviderControlsRevision(value => value + 1) } }
          : !controlProvider && provider && connected
            ? { tone: 'info', text: copy.loadingProviderControls }
            : controlProvider && !remoteControlsValid(controlProvider, controls)
              ? { tone: 'blocked', text: copy.providerControlsChanged }
              : catalog?.providerDiscovery !== 2 && controlProvider
                ? { tone: 'blocked', text: copy.legacyProviderControls }
                : null)}
      />
      {surface.target && createPortal(
        <RightSurfacePanel
          openIds={surface.state.openIds}
          activeId={surface.state.activeId}
          maximized={surface.state.maximized}
          retainTerminal={surface.retainTerminal}
          onOpen={(kind) => dispatchSurface({ type: 'open', kind })}
          onActivate={(kind) => dispatchSurface({ type: 'activate', kind })}
          onClose={(kind) => dispatchSurface({ type: 'close', kind })}
          onHide={() => surface.onAction({ type: 'hide' })}
          onToggleMaximized={() => surface.onAction({ type: 'toggle-maximized' })}
          unavailable={{ artifacts: ARTIFACT_COPY.unavailable, dingtalk: '远端会话暂不支持阿里钉，请在本地会话中使用。' }}
          contents={{
            artifacts: <EmptyState size="card" picture="box" title={ARTIFACT_COPY.unavailable} />,
            dingtalk: <EmptyState size="card" picture="message" title="远端会话暂不支持阿里钉，请在本地会话中使用。" />,
            overview: archiveUnavailable
              ? <EmptyState size="card" picture="overview" title={WORKBENCH_EMPTY_COPY.historyUnavailable} />
              : <OverviewPanel
                  turns={displayTurns} sessionId={sessionId} selected={visibleSelection} remote
                  runtimeProvider={runtimeProviderForAgentId(providerId)} usage={null} stats={null}
                  busy={pollFresh && runActive} onSelect={setSelected} onOpenTurn={openTurnInChat}
                />,
            files: workspaceAvailable
              ? catalog?.workbench === 1
                ? <WorkspacePanel cwd={cwd} api={workbench.workspace} openRequest={fileRequest}
                    ops={catalog?.workbenchOps} hostLabel={workspaceOpsHostLabel(catalog, host)}
                    onClose={() => dispatchSurface({ type: 'close', kind: 'files' })}
                    onDirtyChange={(dirty) => { setWorkspaceDirty(dirty); surface.onDirtyChange?.(dirty) }}
                    onAddReference={(entry) => onDraftInput(draftKey, `${input}${input && !input.endsWith(' ') ? ' ' : ''}${workspaceReferenceToken(entry)} `)} />
                : <RemoteFiles api={api} connectionId={connectionId} context={context} onClose={() => dispatchSurface({ type: 'close', kind: 'files' })} />
              : <EmptyState size="card" picture="folder" title={WORKBENCH_EMPTY_COPY.remoteFilesUnavailable} />,
            'source-control': catalog?.workbench === 1 ? <SourceControlPanel cwd={cwd} api={workbench.sourceControl} active={surface.state.visible && surface.state.activeId === 'source-control'} /> : upgradeWorkbench,
            terminal: catalog?.workbench === 1 ? <Suspense fallback={<DelayedSkeletonRows loading rows={4} label={TERMINAL_EMPTY_COPY.restoring} />}><TerminalSurface cwd={cwd} scopeId={surface.scopeId} api={workbench.terminal} machineLabel={host} active={surface.state.visible && surface.state.activeId === 'terminal'} /></Suspense> : upgradeWorkbench,
            agents: <AgentsSurface turns={displayTurns} busy={pollFresh && runActive} />,
            diff: diffReview ? <TurnDiffReviewPanel review={diffReview} onClose={() => dispatchSurface({ type: 'close', kind: 'diff' })} />
              : <EmptyState size="card" picture="diff" title={WORKBENCH_EMPTY_COPY.diffUnavailable} />
          }}
        />, surface.target
      )}
    </>
  )
}
