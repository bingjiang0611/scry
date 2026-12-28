import { EmptyState } from './primitives/EmptyState'
import { WORKBENCH_EMPTY_COPY } from '../constants/copy'
import { REMOTE_SESSION_COPY } from '../constants/remote-copy'
import { REMOTE_PROJECT_CHAT_COPY as projectCopy } from '../constants/remote-project-chat-copy'
import { COMPOSER_ATTENTION_COPY } from '../constants/composer-attention-copy'
import { useCallback, useEffect, useMemo, useRef } from 'react'
import type { AgentInputAttachment, AgentQuestionResponse } from '@shared/runtime'
import { resolveTurnDiffReview, sessionNetDiffReview } from '../turn-diff'
import { olderHistoryCursor } from '@shared/remote-history-cursor'
import { remoteHistory } from '../remote-project-history'
import type { DesktopRemoteIntent } from '@shared/desktop-remote'
import type { DetectedAgent } from '../env'
import { attachmentsAfterSuccessfulSubmit, inputAttachments, type ComposerDraftAttachment } from '../composer-drafts'
import { REMOTE_ATTACHMENTS_COPY } from '../constants/copy'
import { QUEUE_COPY } from '../constants/queue-copy'
import { refreshDesktopConnections } from '../desktop-connections-store'
import { refreshRemoteCatalog } from '../remote-catalog-store'
import { historyTurns, shouldQueryUnknownIntent } from './DesktopRemote'
import { REMOTE_ACCESS_COPY as copy } from '../constants/copy'
import type { FoundationState } from './RemoteChatFoundation'
import type { PresentationState } from './RemoteChatPresentation'
import type { RemoteChatProps } from './RemoteChat'
import { errorText, projectSubmitError, remoteAgentId } from './RemoteChatShared'
import { workspaceCopy } from '../constants/workspace-copy'
import { consumeWorkspaceDraft, type WorkspaceDraftSelection } from '../workspace-drafts'
import { useRemoteWorktreeSetup } from './RemoteChatWorktreeSetup'




export function useRemoteChatExecution(foundation: FoundationState, presentation: PresentationState, { connectionId, draftStore, queueStore }: Pick<RemoteChatProps, 'connectionId' | 'draftStore' | 'queueStore'>) {
  const { api, connectionRefreshing, readError, connection, connected, host, catalogEntry, catalog, catalogReady, providerSelection, sessionId, pollRef, setTurns, historyEvidence, setHistoryEvidence, intents, setIntents, status, setStatus, error, setError, pollError, pollFresh, historyError, setHistoryError, historyOlderLoading, setHistoryOlderLoading, submitting, setSubmitting, pendingWorktreeRef, setPendingWorktree, connecting, setConnecting, resolvingIntentId, setResolvingIntentId, unknownReceiptError, setUnknownReceiptError, generation, followLatest, provider, context, contextGeneration, draftKey, releaseAttachments, updateDraft, queueKey, queue, editingMessageId, setEditingMessageId, movedMessageId, setMovedMessageId, submissionInFlight } = foundation
  const { chosenModel, validEffort, validPermissionMode, displayTurns, chatNavigation, currentIntent, unknownReceiptBlocked, currentRunStatus, runActive, controlRunId, projectAvailable, contextAvailable } = presentation
  const submission = (text: string, attachments: AgentInputAttachment[] = [], workspace?: WorkspaceDraftSelection) => ({
    context, prompt: text,
    ...(workspace && !('invalid' in workspace) ? { workspace } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(chosenModel ? { modelId: chosenModel.id, modelProviderId: chosenModel.providerId } : {}),
    ...(validEffort ? { effort: validEffort } : {}),
    ...(validPermissionMode ? { permissionMode: validPermissionMode } : {})
  })
  const execute = async (request: ReturnType<typeof submission>, queued: boolean, submittedAttachments: ComposerDraftAttachment[] = []): Promise<void> => {
    if (submissionInFlight.current) return
    submissionInFlight.current = true
    const submittedGeneration = contextGeneration.current
    const submittedKey = draftKey
    chatNavigation.cancel()
    followLatest.current = true
    foundation.flushProjectHistory()
    setSubmitting(true); setError(null); setStatus(null)
    const isNewWorktree = !queued && request.workspace?.intent.kind === 'newWorktree'
    if (isNewWorktree && request.workspace) {
      setPendingWorktree({
        draftKey: submittedKey,
        prompt: request.prompt,
        attachments: submittedAttachments,
        workspace: request.workspace,
        cancelling: false,
        cancelRequested: false
      })
    }
    let acknowledged = false
    try {
      const intent = await api.submit(connectionId, request)
      acknowledged = true
      foundation.project?.refresh()
      if (queued) queueStore.submitted(queueKey, intent)
      else {
        if (request.workspace) {
          draftStore.update(current => consumeWorkspaceDraft(current, submittedKey, request.workspace!.operationId, undefined, {
            input: request.prompt, attachments: submittedAttachments, workspace: request.workspace
          }))
        } else {
          const current = draftStore.getSnapshot().get(submittedKey)
          if (current) {
            const unchangedText = current.input.trim() === request.prompt
            const remaining = attachmentsAfterSuccessfulSubmit(current.attachments, new Set(submittedAttachments.map(attachment => attachment.id)))
            if (unchangedText || remaining.length !== current.attachments.length) {
              updateDraft(submittedKey, (draft) => ({ input: unchangedText ? '' : draft.input, attachments: remaining }))
            }
          }
        }
        if (!isNewWorktree) {
          releaseAttachments(submittedAttachments.filter(attachment => !draftStore.getSnapshot().get(submittedKey)?.attachments.some(current => current.id === attachment.id)))
        }
      }
      if (submittedGeneration !== contextGeneration.current) {
        if (isNewWorktree) {
          releaseAttachments(submittedAttachments)
          setPendingWorktree(null)
        }
        return
      }
      if (isNewWorktree) {
        const pending = pendingWorktreeRef.current
        const alreadyRequestedCancel = Boolean(pending?.cancelRequested && pending.workspace.operationId === request.workspace?.operationId)
        setPendingWorktree(current => current && current.workspace.operationId === request.workspace?.operationId
          ? { ...current, intentId: intent.intentId, ...(intent.runId ? { runId: intent.runId } : {}) }
          : current)
        if (alreadyRequestedCancel && intent.runId) {
          void api.stop(connectionId, intent.runId).catch((reason) => {
            if (submittedGeneration === contextGeneration.current) setError(errorText(reason))
          })
        }
      }
      if (intent?.intentId && intent.context) {
        setIntents((current) => [...current.filter((item) => item.intentId !== intent.intentId), intent])
        if (shouldQueryUnknownIntent(intent)) {
          const queried = await api.intentStatus(connectionId, intent.intentId)
          if (submittedGeneration !== contextGeneration.current) return
          if (queried?.intentId && queried.context) {
            setIntents((current) => current.map((item) => item.intentId === queried.intentId ? queried : item))
          }
        }
      }
    } catch (reason) {
      if (isNewWorktree && !acknowledged) setPendingWorktree(null)
      if (queued && !acknowledged) queueStore.fail(queueKey)
      if (submittedGeneration === contextGeneration.current) {
        const detail = context.projectChat && !acknowledged ? projectSubmitError(reason) : errorText(reason)
        setError(detail.includes('desktop_remote_attachments_unsupported') ? REMOTE_ATTACHMENTS_COPY.unsupported : detail)
        setStatus(null)
      }
    } finally {
      submissionInFlight.current = false
      setSubmitting(false)
      void pollRef.current?.()
    }
  }
  const attachmentBytes = (attachment: AgentInputAttachment): number => attachment.size ?? Math.floor(attachment.dataBase64.length * 3 / 4)
  const attachmentError = (attachments: readonly AgentInputAttachment[]): string | null => {
    const capability = catalog?.attachments
    const maxBytes = capability?.maxBytes ?? 512 * 1024
    const maxTotalBytes = capability?.maxTotalBytes ?? 700 * 1024
    if (attachments.length > (capability?.maxCount ?? 16)) return REMOTE_ATTACHMENTS_COPY.tooMany
    if (attachments.some(attachment => attachmentBytes(attachment) > maxBytes) || attachments.reduce((total, attachment) => total + attachmentBytes(attachment), 0) > maxTotalBytes) return REMOTE_ATTACHMENTS_COPY.tooLarge
    return null
  }
  const submit = async (): Promise<void> => {
    const draft = draftStore.getSnapshot().get(draftKey)
    const text = (draft?.input ?? '').trim()
    const submittedAttachments = draft?.attachments ?? []
    const attachments = inputAttachments(submittedAttachments)
    if (!contextAvailable || unknownReceiptBlocked || (!text && attachments.length === 0) || submitting) return
    if (draft?.workspace && ('invalid' in draft.workspace || catalog?.managedWorktrees !== 1 || sessionId || context.projectChat)) {
      setError(workspaceCopy.invalidSelection)
      return
    }
    const limitError = attachmentError(attachments)
    if (limitError) { setError(limitError); return }
    const request = submission(text, attachments, draft?.workspace)
    if (draft?.workspace && (runActive || queue.prompts.length > 0)) {
      setError(workspaceCopy.firstSendOnly)
      return
    }
    if (runActive || queue.prompts.length > 0) {
      // D1: the host owns the queue. A message sent while the session is busy goes to the host's queue
      // with `mode: 'queue'`, so the Mac App and every other client show the same entry and dispatch
      // order. The local store only holds it until the host receipts it: an unacknowledged send stays
      // as a draft the user can resend, instead of a queue that silently disagrees with the host.
      try {
        if (editingMessageId) {
          const edited = editingMessageId
          const moved = queueStore.enqueueEdited(queueKey, connectionId, edited, request)
          if (moved) {
            setMovedMessageId(moved.messageId)
          } else {
            setError(QUEUE_COPY.editMissing)
            queueStore.enqueue(queueKey, connectionId, request)
          }
          setEditingMessageId(null)
        } else {
          queueStore.enqueue(queueKey, connectionId, request)
        }
        updateDraft(draftKey, () => ({ input: '', attachments: [] }))
        releaseAttachments(submittedAttachments)
      } catch (reason) { setError(errorText(reason)) }
      return
    }
    await execute(request, false, submittedAttachments)
  }
  useEffect(() => {
    // D1: a held draft is a message the host has not receipted yet, not a queue entry waiting for a
    // free session. It goes out immediately with `mode: 'queue'`, busy or not, so nothing here waits on
    // `runActive` — that wait is the host's, and it is the one every client can see.
    if (!contextAvailable || unknownReceiptBlocked || submitting || pollError || submissionInFlight.current) return
    const next = queueStore.claim(queueKey, editingMessageId ?? undefined)
    if (next) void execute(next.submission, true)
  }, [queue, contextAvailable, unknownReceiptBlocked, submitting, pollError, queueKey, editingMessageId])

  useEffect(() => {
    if (!editingMessageId) return
    if (queue.prompts.some(prompt => prompt.messageId === editingMessageId)) return
    setEditingMessageId(null)
  }, [editingMessageId, queue.prompts])

  useEffect(() => {
    if (!movedMessageId) return
    const timer = window.setTimeout(() => setMovedMessageId(null), 2500)
    return () => window.clearTimeout(timer)
  }, [movedMessageId])
  const resolveUnknown = async (intent: DesktopRemoteIntent): Promise<void> => {
    if (resolvingIntentId) return
    setResolvingIntentId(intent.intentId)
    queueStore.pauseConnection(connectionId)
    setUnknownReceiptError(null)
    setError(null)
    try {
      const resolved = await api.resolveIntent(connectionId, intent.intentId)
      setIntents((current) => current.map((item) => item.intentId === resolved.intentId ? resolved : item))
      setStatus(null)
    } catch (reason) {
      const detail = errorText(reason)
      setUnknownReceiptError(detail.includes('desktop_remote_unknown_op')
        ? copy.unknownReceiptUpgrade(host)
        : copy.unknownReceiptFailure(detail))
    } finally { setResolvingIntentId(null) }
  }
  const currentControl = useRef(controlRunId)
  currentControl.current = controlRunId
  const stillSelected = () => !context.projectChat || currentControl.current === controlRunId
  const stop = async (): Promise<void> => {
    const runId = controlRunId
    if (!stillSelected()) return
    if (!runId) { setError(projectCopy.noActiveRun); return }
    try {
      await api.stop(connectionId, runId)
      if (stillSelected()) setStatus(projectCopy.stopping)
    } catch (reason) { if (stillSelected()) setError(errorText(reason)) }
  }
  const answer = async (response: AgentQuestionResponse): Promise<void> => {
    const runId = controlRunId
    const matches = !context.projectChat || presentation.visibleRun?.pendingQuestions?.some(question =>
      question.runId === response.runId && question.questionId === response.questionId)
    if (!connected || !runId || !matches || !stillSelected()) {
      const reason = new Error(projectCopy.questionUnavailable)
      if (stillSelected()) setError(reason.message)
      throw reason
    }
    try {
      await api.answer(connectionId, runId, response)
      if (stillSelected()) setStatus(projectCopy.answered)
    } catch (reason) {
      if (stillSelected()) setError(errorText(reason))
      throw reason
    }
  }
  const olderRequest = useRef(0)
  const loadOlderHistory = async (): Promise<void> => {
    // D6: prefer the host's detail cursor; the numeric offset is the older trace-archive path.
    const cursor = olderHistoryCursor(historyEvidence)
    if (!connected || !cursor || (!sessionId && !context.projectChat)) return
    if (historyOlderLoading) return
    setHistoryOlderLoading(true)
    if (context.projectChat && foundation.historyLoading) {
      foundation.deferredProjectHistory.current = true
      foundation.setHistoryLoading(false)
    }
    const request = ++olderRequest.current
    const sequence = ++generation.current
    try {
      const history = await remoteHistory(api, connectionId, context, { ...cursor, projectPages: historyEvidence?.projectPages })
      if (sequence !== generation.current) return
      setTurns((current) => [...historyTurns(history), ...current])
      setHistoryError(null)
      setHistoryEvidence({ status: history.status, reason: history.reason, hasOlder: history.hasOlder, before: history.before,
        snapshot: history.snapshot, detailCursor: history.detailCursor, partial: history.partial, projectPages: history.projectPages })
    } catch (reason) { if (sequence === generation.current) setHistoryError(errorText(reason)) }
    finally { if (request === olderRequest.current) setHistoryOlderLoading(false) }
  }
  const connect = useCallback(async (): Promise<void> => {
    setConnecting(true); setError(null)
    try {
      await api.connect(connectionId)
      await refreshDesktopConnections()
      await refreshRemoteCatalog(connectionId)
    } catch (reason) { setError(errorText(reason)) } finally { setConnecting(false) }
  }, [api, connectionId])

  const missingAgentId = providerSelection && catalog && !provider
    ? remoteAgentId({ id: (JSON.parse(providerSelection) as [string, string])[0], agentProfileId: (JSON.parse(providerSelection) as [string, string])[1] || undefined })
    : null
  const agents = useMemo<DetectedAgent[]>(() => {
    const listed = (catalog?.providers ?? []).map((item) => ({ id: remoteAgentId(item), name: item.label, bin: item.id, path: `${host} · ${item.id}`, ...(item.agentProfileId ? { agentProfileId: item.agentProfileId } : {}) }))
    if (missingAgentId) listed.push({ id: missingAgentId, name: '原 Provider / profile 已不可用', bin: '', path: host })
    return listed
  }, [catalog, host, missingAgentId])
  const unavailableAgentIds = useMemo(() => new Set([
    ...(catalog?.providers ?? []).filter((item) => !item.available).map(remoteAgentId),
    ...(missingAgentId ? [missingAgentId] : [])
  ]), [catalog, missingAgentId])
  const selectedAgentId = provider ? remoteAgentId(provider) : missingAgentId ?? ''
  const workspaceSetup = useRemoteWorktreeSetup(foundation, connectionId, controlRunId, currentRunStatus)

  const unknownIntent = intents.find((intent) => intent.status === 'unknown')
  const noticeError = error ?? pollError ?? (historyError && displayTurns.length > 0 ? REMOTE_SESSION_COPY.refreshHistoryFailed : null) ?? catalogEntry?.error
  const notice = connectionRefreshing || (connected && !noticeError && (!catalogReady || !pollFresh))
    ? { tone: 'info' as const, text: copy.loadingDesktopStatus }
    : !connected
    ? {
        tone: 'blocked' as const,
        text: !connection
          ? '这台主机已不在保存列表中。草稿会保留，不会改用本机执行。'
          : readError
            ? `无法确认 ${host} 的连接状态。草稿会保留，不会改用本机执行。`
            : connection.state === 'pairing'
              ? `${host} 尚未批准此设备。请在“主机”页完成配对。`
              : `${host} 未连接。草稿会保留，连接后不会自动发送。`,
        ...(connection && connection.state === 'disconnected' && !readError
          ? { action: { label: connecting ? '正在连接…' : '连接', onClick: () => void connect(), disabled: connecting } }
          : {})
      }
    : unknownIntent
      ? { tone: 'blocked' as const,
          text: copy.unknownReceiptNotice(unknownIntent.context?.cwd ?? context.cwd, unknownReceiptError ?? unknownIntent.failure),
          action: { label: resolvingIntentId === unknownIntent.intentId ? copy.unknownReceiptResolving : copy.unknownReceiptResolve,
            onClick: () => void resolveUnknown(unknownIntent), disabled: resolvingIntentId !== null } }
    : noticeError
      ? { tone: 'error' as const, text: noticeError }
      : queue.paused && queue.prompts.length > 0
        ? { tone: 'blocked' as const,
            text: queue.writeUnknown ? COMPOSER_ATTENTION_COPY.unknownWriteNotice : '远程队列已暂停；重连不会自动发送。',
            action: queue.writeUnknown
              ? { label: COMPOSER_ATTENTION_COPY.unknownWriteAcknowledge, onClick: () => { setError(null); queueStore.acknowledgeUnknown(queueKey) } }
              : { label: '继续队列', onClick: () => queueStore.resume(queueKey) } }
      : currentRunStatus?.state === 'unknown'
        ? { tone: 'blocked' as const, text: `远程运行结果未知${currentRunStatus.detail ? ` · ${currentRunStatus.detail}` : ''}；不会自动重试。` }
        : status && (submitting || runActive) && !workspaceSetup
          ? { tone: 'info' as const, text: status }
          : !workspaceSetup && currentIntent?.status === 'recorded' && (!currentRunStatus || currentRunStatus.state === 'recorded')
            ? { tone: 'info' as const, text: '已记录提交，等待远端派发…' }
            : !workspaceSetup && submitting && !currentIntent
              ? { tone: 'info' as const, text: '正在提交到远端…' }
              : null

  const diffReview = sessionNetDiffReview(displayTurns) ?? resolveTurnDiffReview(displayTurns)
  const workspaceAvailable = projectAvailable
  const upgradeWorkbench = <EmptyState size="card" title={WORKBENCH_EMPTY_COPY.upgrade} />
  return { submission, execute, attachmentBytes, attachmentError, submit, resolveUnknown, stop, answer, loadOlderHistory, historyOlderLoading, connect, missingAgentId, agents, unavailableAgentIds, selectedAgentId, unknownIntent, noticeError, notice, diffReview, workspaceAvailable, upgradeWorkbench, workspaceSetup }
}
export type ExecutionState = ReturnType<typeof useRemoteChatExecution>
