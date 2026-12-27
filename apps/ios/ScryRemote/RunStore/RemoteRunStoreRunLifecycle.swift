import Foundation
import RemoteTransport

extension RemoteRunStore {
  // A page keeps its display identity while a running Provider may hand back
  // a newer resume ID. Use the exact same destination for editing and sending.
  func composerIdentity(for page: SessionIdentity?) -> SessionIdentity? {
    guard let page, page == activeSessionIdentity, let resume = liveExternalSessionId else { return page }
    return page.bound(to: resume)
  }

  @discardableResult
  func resetRun() -> Bool {
    guard !hasUnresolvedRun else {
      submitError = "当前任务仍未完成观察或提交核对，已保留原运行"
      return false
    }
    archiveActiveTurnIfNeeded()
    clearRunState()
    return true
  }

  // Leave the focused run running on the Mac and stop watching it here, so the
  // user can open another session or start a new task. An unacknowledged
  // message stays in the outbox and keeps sending in the background.
  // Its partial live turn is not archived as "completed"; the host live-run
  // list keeps showing the run, its questions and stop, and history shows its
  // content once the Provider writes it.
  func detachFocusedRun() -> Bool {
    guard !historyOnly else { return false }
    if !hasUnresolvedRun { return resetRun() }
    clearRunState()
    return true
  }

  func clearRunState() {
    prefetchTask?.cancel()
    generation += 1
    pollTask?.cancel(); pollTask = nil
    historyTask?.cancel(); historyTask = nil
    // Unfocus only; its outbox delivery task keeps running.
    pendingSubmission = nil
    activeRouting = nil
    clearRecoveryCheckpoint()
    lifecycle = .unknown
    output = []
    seenOutputSequences = []
    prompt = nil
    sentAttachments = []
    runId = nil
    truncated = false
    resultSummary = nil
    submitError = nil
    queuedSendNotice = nil
    queuedSendNoticeIdentity = nil
    liveExternalSessionId = nil
    liveHostRunId = nil
    observationInterrupted = false
    observationReconnecting = false
    stopRequesting = false
    stopRequested = false
    stopError = nil
    terminalDrainCompleted = false
    pendingQuestions = []
    pendingQuestionAnswerId = nil
    questionAnswering = false
    questionError = nil
    archivedActiveTurn = false
    restoredControlErrors = [:]
    contextNeedsRestore = false
  }

  func archiveActiveTurnIfNeeded() {
    guard !archivedActiveTurn, let identity = activeSessionIdentity,
          let prompt, !prompt.isEmpty, isTerminal(generation: generation, identity: identity) else { return }
    let turn = CompletedLiveTurn(id: runId ?? UUID().uuidString.lowercased(), runId: runId,
      prompt: prompt, attachments: sentAttachments, lifecycle: lifecycle, output: output,
      resultSummary: resultSummary, externalSessionId: liveExternalSessionId, hostRunId: liveHostRunId)
    completedLiveTurns[identity, default: []].append(turn)
    archivedActiveTurn = true
  }

  // One explicit destination supplies the full route. A different, explicitly
  // opened session can start its own turn but cannot queue behind the old one.
  @discardableResult
  func submitFollowUp(prompt: String, to target: SessionIdentity, attachments: [RemoteRunClient.Attachment] = []) -> Bool {
    guard !historyOnly else { return false }
    let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return false }
    let resume = target.externalSessionId
    if target.projectChat != nil {
      guard ownsProjectConversation(target), target == activeSessionIdentity else {
        submitError = ConnectionCopy.sessionContextMismatch
        return false
      }
    } else if resume?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty != false {
      submitError = "缺少原会话标识，已阻止切换会话继续"
      return false
    }
    let focused = composerIdentity(for: activeSessionIdentity) == target
    guard selectionMatches(target), controlsReady, focused || !hasUnresolvedRun else {
      submitError = ConnectionCopy.sessionContextMismatch
      return false
    }
    #if DEBUG
    if mockMode { applyMockRun(prompt: trimmed, attachments: attachments); liveExternalSessionId = resume; return true }
    #endif
    guard targetScope?.isLocal != false || executionTargetAvailable else {
      submitError = ConnectionCopy.targetSendUnavailable
      return false
    }
    guard makeClient() != nil else { submitError = "尚未配对"; return false }
    // Keep completed turns on their original display page across ID rotation.
    let identity = focused ? activeSessionIdentity ?? target : target
    // One turn per conversation: a follow-up must not race its own earlier message.
    guard backgroundSend(for: identity) == nil, backgroundSend(for: target) == nil else {
      submitError = "已有一条消息在等 Mac 排队，等它发出后再发"
      return false
    }
    let modelId = chosenModel?.id
    let modelProviderId = chosenModel?.providerId
    let effort = chosenEffort
    let permission = permissionMode
    // D2: the same conversation's run is live on the host, so this message becomes a queue claim
    // behind it. An undelivered message or another session's run is not that: it waits for its own
    // receipt, because queueing behind a run the user cannot see would reorder their own list.
    let projectQueue = target.projectChat != nil && hasUnresolvedRun && canQueueBehindLiveRun
    let queueBehind = target.projectChat == nil ? Self.queueClaimFor(hasUnresolvedRun: hasUnresolvedRun,
      canQueueBehindLiveRun: canQueueBehindLiveRun, liveHostRunId: liveHostRunId) : nil
    if hasUnresolvedRun, queueBehind == nil, !projectQueue {
      submitError = "当前任务仍在发送或运行中，请先返回该任务"
      return false
    }
    let routing = RemoteRunClient.Routing(cwd: target.cwd, providerId: target.providerId,
                                          agentProfileId: target.agentProfileId, prompt: trimmed,
                                          modelId: modelId, modelProviderId: modelProviderId,
                                          effort: effort, permissionMode: permission,
                                          resume: resume, queueBehindRunId: queueBehind, projectChat: target.projectChat,
                                          attachments: attachments)
    if projectQueue || queueBehind != nil { return sendQueued(routing: routing, identity: identity) }
    return sendFocused(PendingSubmission(intentId: UUID().uuidString.lowercased(), routing: routing, identity: identity))
  }
}
