import Foundation
import RemoteTransport

#if DEBUG
extension RemoteRunStore {
  static func selfTestPreviewConnectionIsolation() -> [(String, Bool)] {
    let suite = "ScryPreviewIsolation.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let connections = RemoteConnectionStore(defaults: defaults)
    let connection = RemoteConnection(relayHost: "fixture.invalid", relayPort: 443, relayTLS: "system",
      hostId: "fixture", anchorPEM: "fixture-anchor", deviceId: "fixture-grant")
    connections.save(connection)
    let store = RemoteRunStore(connections: connections)
    var checks = [("preview.normalClientAvailable", store.makeClient()?.connection == connection)]
    store.mockMode = true
    let blocked = store.makeClient() == nil && store.loadConnection() == nil
    checks.append(("preview.pairedTransportBlocked", blocked))
    // A failing control must not send even a fixture request. The positive
    // client check above proves this is not merely an unpaired installation.
    guard blocked else { return checks }

    let identity = SessionIdentity.opened(providerId: "pi", cwd: "/fixture", externalSessionId: "session")
    store.activeSessionIdentity = identity
    store.runId = "mock-run-visual-only"
    store.lifecycle = .running
    store.observationInterrupted = true
    store.foregrounded()
    store.prepareForSession(providerId: "pi", cwd: "/fixture", externalSessionId: "session")
    store.stopRun()
    checks.append(("preview.noObservationOrStop", store.pollTask == nil && store.liveRunsTask == nil &&
      !store.stopRequesting && store.lifecycle == .running))

    store.historyWindow = G0Transport.RunHistoryTurnsPage(turns: [], offset: 1,
      totalTurns: 1, hasOlder: true, snapshot: "fixture", source: "indexed_archive", completeness: "partial")
    store.loadOlderHistory(providerId: "pi", cwd: "/fixture", externalSessionId: "session")
    checks.append(("preview.noPagedHistoryTransport", store.historyTask == nil))

    let liveJSON = #"{"origin":"mac","runId":"fixture-live","providerId":"pi","cwd":"/fixture","externalSessionId":"session","prompt":"fixture","state":"running","questions":[]}"#
    let live = try! JSONDecoder().decode(G0Transport.LiveRun.self, from: Data(liveJSON.utf8))
    store.followDetached(live)
    store.stopLiveRun(live)
    checks.append(("preview.noDetachedTransportOrStop", store.detachedTask == nil && store.liveActionRunId == nil))
    store.mockMode = false
    checks.append(("preview.pairingPreserved", connections.load() == connection && store.makeClient()?.connection == connection))
    return checks
  }

  static func selfTestModelSelection() -> [(String, Bool)] {
    let suite = "scry-model-selection-" + UUID().uuidString
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let connections = RemoteConnectionStore(defaults: defaults)
    let store = RemoteRunStore(connections: connections, stateDirectory: nil)
    let efforts = [G0Transport.RunControlOption(id: "high", label: "High")]
    let models = ["a", "b"].map {
      G0Transport.RunModelOption(id: $0, providerId: "openai", label: $0, efforts: efforts)
    }
    let provider = G0Transport.RunProviderRef(id: "pi", label: "Pi", available: true,
      agentProfileId: "profile-a", models: models, efforts: efforts)
    store.providers = .loaded([provider])
    store.chosen = .init(path: "/repo", label: "repo")
    store.chooseProvider(provider)
    store.applyProviderControls(provider, cwd: "/repo")
    store.chooseModel(models[0].selectionId)
    store.chooseEffort("high")
    let a = SessionIdentity.opened(providerId: "pi", agentProfileId: "profile-a", cwd: "/repo", externalSessionId: "a")
    let b = SessionIdentity.opened(providerId: "pi", agentProfileId: "profile-a", cwd: "/repo", externalSessionId: "b")
    // Drive actual navigation before pairing; no transport or real app state.
    func open(_ identity: SessionIdentity) {
      store.loadHistory(providerId: identity.providerId, cwd: identity.cwd,
        externalSessionId: identity.externalSessionId!, agentProfileId: identity.agentProfileId)
      store.applyPreferredProvider(identity.providerId, agentProfileId: identity.agentProfileId)
    }
    open(a)
    var checks = [("model.newSessionDoesNotInheritDraft", store.chosenModelId == nil && store.chosenEffort == nil)]
    store.chooseModel(models[0].selectionId); store.chooseEffort("high")
    let routing = RemoteRunClient.Routing(cwd: "/repo", providerId: "pi", agentProfileId: "profile-a",
      prompt: "running", modelId: "a", modelProviderId: "openai", effort: "high")
    store.outbox = [.init(intentId: "running-a", routing: routing, identity: a)]
    open(b)
    checks.append(("model.otherSessionStartsIndependently", store.chosenModelId == nil && store.chosenEffort == nil))
    store.chooseModel(models[1].selectionId)
    checks.append(("model.runningRoutingIsFrozen", store.outbox.first?.routing == routing))
    open(a)
    checks.append(("model.sessionRestoresModelAndEffort", store.chosenModelId == models[0].selectionId && store.chosenEffort == "high"))
    store.loadProviders(preferredId: "pi", preferredAgentProfileId: "profile-a")
    checks.append(("model.reloadKeepsSelection", store.chosenModelId == models[0].selectionId && store.chosenEffort == "high"))
    open(b)
    checks.append(("model.secondSessionUnaffected", store.chosenModelId == models[1].selectionId && store.chosenEffort == nil))
    store.chooseModel(nil)
    open(a); open(b)
    checks.append(("model.explicitAutoIsRemembered", store.chosenModelId == nil && store.controlsReady))
    store.resetNewTaskContext()
    store.chosen = .init(path: "/repo", label: "repo")
    store.chooseProvider(provider)
    store.applyProviderControls(provider, cwd: "/repo")
    checks.append(("model.newTaskPreferenceIsSeparate", store.chosenModelId == models[0].selectionId && store.chosenEffort == "high"))
    open(b)
    checks.append(("model.returnFromNewTaskRestoresSameSession", store.chosenModelId == nil && store.chosenEffort == nil))
    open(a)
    let missing = G0Transport.RunProviderRef(id: "pi", label: "Pi", available: true,
      agentProfileId: "profile-a", models: [], efforts: [])
    store.applyProviderCatalog([missing])
    checks.append(("model.catalogLossCannotSelectAuto", store.chosenModelId == models[0].selectionId && !store.controlsReady && store.modelSelectionIssue != nil))
    store.applyProviderCatalog([provider])
    checks.append(("model.catalogRecoveryRestoresReadiness", store.controlsReady && store.chosenEffort == "high"))
    let noEffort = G0Transport.RunProviderRef(id: "pi", label: "Pi", available: true,
      agentProfileId: "profile-a", models: models.map { .init(id: $0.id, providerId: $0.providerId, label: $0.label, efforts: []) })
    store.applyProviderCatalog([noEffort])
    checks.append(("model.effortLossCannotSelectDefault", store.chosenEffort == "high" && !store.controlsReady && store.modelSelectionIssue == ConnectionCopy.selectedEffortUnavailable))
    store.applyProviderCatalog([provider])
    store.chooseModel(models[1].selectionId)
    checks.append(("model.modelChangeResetsEffort", store.chosenEffort == nil))
    let otherProfile = G0Transport.RunProviderRef(id: "pi", label: "Pi B", available: true,
      agentProfileId: "profile-b", models: models)
    let profileB = SessionIdentity.opened(providerId: "pi", agentProfileId: "profile-b", cwd: "/repo", externalSessionId: "a")
    store.providers = .loaded([provider, otherProfile])
    open(profileB)
    checks.append(("model.profileIsolation", store.chosenModelId == nil))
    open(a)
    checks.append(("model.originalProfileRetained", store.chosenModelId == models[1].selectionId))
    store.activeRouting = routing; store.contextNeedsRestore = true
    store.modelSelectionSession = a
    store.chooseModel(nil)
    store.restoreActiveContext()
    checks.append(("model.recoveryCannotOverwriteExplicitAuto", store.chosenModelId == nil))
    store.contextNeedsRestore = false
    let local = SessionIdentity.new(providerId: "pi", agentProfileId: "profile-a", cwd: "/repo")
    store.activeSessionIdentity = local; store.modelSelectionSession = local
    store.chooseModel(models[1].selectionId)
    let marker = "{\"event\":\"session\",\"externalSessionId\":\"provider-assigned\"}"
    let eventData = try! JSONSerialization.data(withJSONObject: ["seq": 1, "at": 1, "runId": "running-a", "kind": "run_progress", "detail": marker])
    let event = try! JSONDecoder().decode(G0Transport.RunLedgerEvent.self, from: eventData)
    store.apply(event: event, generation: store.generation, identity: local)
    let external = SessionIdentity.opened(providerId: "pi", agentProfileId: "profile-a", cwd: "/repo", externalSessionId: "provider-assigned")
    open(b); open(external)
    checks.append(("model.providerSessionIDKeepsSelection", store.chosenModelId == models[1].selectionId))
    open(a)
    // Persist with an isolated public pairing descriptor, then recreate the store.
    // No client method is called after installing the descriptor.
    let connection = RemoteConnection(relayHost: "fixture.invalid", relayPort: 443, relayTLS: "system",
      hostId: "host-a", anchorPEM: "fixture", deviceId: "device-a")
    connections.save(connection)
    store.chooseModel(models[0].selectionId); store.chooseEffort("high")
    let reopened = RemoteRunStore(connections: connections, stateDirectory: nil)
    reopened.modelSelectionSession = a; reopened.chooseProvider(provider)
    checks.append(("model.relaunchKeepsSelection", reopened.chosenModelId == models[0].selectionId && reopened.chosenEffort == "high"))
    connections.save(RemoteConnection(relayHost: "fixture.invalid", relayPort: 443, relayTLS: "system",
      hostId: "host-b", anchorPEM: "fixture-b", deviceId: "device-b"))
    reopened.restoreModelSelection()
    checks.append(("model.hostIsolation", reopened.chosenModelId == nil))
    connections.save(connection); reopened.restoreModelSelection()
    checks.append(("model.originalHostRetained", reopened.chosenModelId == models[0].selectionId))
    return checks + checkProviderPermissionSelection()
  }

  private static func checkProviderPermissionSelection() -> [(String, Bool)] {
    let store = RemoteRunStore(stateDirectory: nil)
    store.mockMode = true
    let root = G0Transport.RunProjectRef(path: "/repo", label: "repo")
    let full = G0Transport.RunControlOption(id: "full_access", label: "本机完全访问")
    let normal = G0Transport.RunControlOption(id: "default", label: "默认审批")
    var checks: [(String, Bool)] = []
    for id in ["pi", "rotom"] {
      store.resetNewTaskContext()
      store.chooseProject(root)
      let target = G0Transport.RunProviderRef(id: id, label: id, available: true,
        agentProfileId: "\(id):default", permissions: [full])
      store.chooseProvider(target)
      checks.append(("controls.\(id).requiresExplicitAccess", !store.controlsReady &&
        store.permissionSelectionIssue != nil && store.permissionMode != "full_access"))
      store.useProviderDefaultsForRestoredControls()
      checks.append(("controls.\(id).resetCannotGrantAccess", !store.controlsReady && store.permissionMode != "full_access"))
      store.applyProviderCatalog([target])
      store.retryProviderControls()
      checks.append(("controls.\(id).refreshCannotGrantAccess", !store.controlsReady &&
        !store.submit(prompt: "blocked", providerId: id) && store.outbox.isEmpty))
      store.choosePermission(full.id)
      store.retryProviderControls()
      checks.append(("controls.\(id).explicitChoiceSurvivesRefresh", store.controlsReady && store.permissionMode == full.id))
      store.chosen = nil
      store.invalidateProviderReads()
      store.loadSessionProviderControls(providerId: id, agentProfileId: target.agentProfileId, cwd: "/opened")
      checks.append(("controls.\(id).missingProjectCannotCarryAccessToHistory",
        !store.controlsReady && store.permissionMode != full.id))
      store.choosePermission(full.id)
      store.chooseProject(.init(path: "/another", label: "another"))
      checks.append(("controls.\(id).otherProjectRequiresSelection", !store.controlsReady && store.permissionMode != full.id))
      store.choosePermission(full.id)
      let other = G0Transport.RunProviderRef(id: id, label: id, available: true,
        agentProfileId: "\(id):second", permissions: [full])
      store.chooseProvider(other)
      checks.append(("controls.\(id).otherProfileRequiresSelection", !store.controlsReady && store.permissionMode != full.id))
    }
    store.resetNewTaskContext()
    store.chooseProject(root)
    let initial = G0Transport.RunProviderRef(id: "codex", label: "Codex", available: true, permissions: [full, normal])
    store.chooseProvider(initial)
    checks.append(("controls.orderDoesNotGrantAccess", store.controlsReady && store.permissionMode == normal.id))
    store.applyProviderCatalog([.init(id: "codex", label: "Codex", available: true, permissions: [full])])
    store.retryProviderControls()
    checks.append(("controls.disappearingDefaultDoesNotGrantAccess", !store.controlsReady && store.permissionMode != full.id))
    let forced = G0Transport.RunControlOption(id: full.id, label: full.label, isDefault: true)
    store.chooseProvider(.init(id: "rotom", label: "Rotom", available: true,
      agentProfileId: "rotom:default", permissions: [forced]))
    checks.append(("controls.ownerConfiguredModeVisible", store.controlsReady && store.permissionMode == full.id))
    store.chooseProvider(initial)
    store.choosePermission(full.id)
    let legacy = G0Transport.RunProviderRef(id: initial.id, label: initial.label, available: true)
    store.applyProviderControls(legacy, cwd: root.path)
    checks.append(("controls.legacyNeedsExplicitReset", !store.controlsReady && store.permissionMode == full.id &&
      store.permissionOptions.map(\.id) == [normal.id]))
    store.useProviderDefaultsForRestoredControls()
    checks.append(("controls.legacyResetRecoversDefault", store.controlsReady && store.permissionMode == normal.id))
    store.choosePermission(full.id)
    checks.append(("controls.legacyRefusesFullAccess", store.permissionMode == normal.id && store.permissionOptions.isEmpty))
    return checks
  }

  static func selfTestInteractionState() -> [(String, Bool)] {
    // -selfTest skips restoring disk state; mockMode prevents any checkpoint
    // deletion. Exercise the real admission and projection methods in memory.
    let store = RemoteRunStore(stateDirectory: nil)
    store.mockMode = true
    store.chosen = .init(path: "/fixture", label: "fixture")
    store.providerControlsLoaded = true
    store.providerControlsCwd = "/fixture"
    var checks: [(String, Bool)] = []
    let identity = SessionIdentity.new(providerId: "codex", cwd: "/fixture")
    let routing = RemoteRunClient.Routing(cwd: "/fixture", providerId: "codex", agentProfileId: nil, prompt: "same prompt")
    store.activeSessionIdentity = identity
    store.pendingSubmission = PendingSubmission(intentId: "keep-this-intent", routing: routing, identity: identity)
    store.lifecycle = .submitting
    checks.append(("pending.resetRejected", !store.resetRun() && store.pendingSubmission?.intentId == "keep-this-intent"))
    checks.append(("pending.submitRejected", !store.submit(prompt: "next", providerId: "codex") && store.pendingSubmission?.intentId == "keep-this-intent"))
    store.outbox = [store.pendingSubmission!]
    checks.append(("pending.detachDoesNotBlock", store.detachFocusedRun() && !store.hasUnresolvedRun && store.pendingSubmission == nil))
    checks.append(("pending.detachKeepsOutbox", store.backgroundSends.map(\.intentId) == ["keep-this-intent"] &&
      store.backgroundSend(for: identity)?.routing.prompt == "same prompt"))
    store.discardRejectedSend("keep-this-intent")
    checks.append(("pending.unansweredSendNotDiscardable", store.outbox.count == 1))
    store.outbox[0].failure = "invalid_request"
    store.discardRejectedSend("keep-this-intent")
    checks.append(("pending.rejectedSendDiscardable", store.outbox.isEmpty))
    let file = OutboxFile(version: 1, hostId: "host", items: [PendingSubmission(intentId: "a", routing: routing, identity: identity, failure: "x")])
    let decoded = (try? JSONEncoder().encode(file)).flatMap { try? JSONDecoder().decode(OutboxFile.self, from: $0) }
    checks.append(("outbox.roundTrip", decoded?.items == file.items && decoded?.hostId == "host"))
    let client = RemoteRunClient(connection: RemoteConnection(relayHost: "fixture.invalid", relayPort: 443,
      relayTLS: "system", hostId: "fixture", anchorPEM: "fixture", deviceId: "device"))
    for code in ["grant_revoked", "missing_credentials"] {
      let pending = PendingSubmission(intentId: code, routing: routing, identity: identity)
      store.outbox = [pending]; store.reachable = true; store.connectionObservation = .reachable
      store.deliveryFinished(pending, result: .uncertain(code), client: client)
      checks.append(("connection.uncertainty.\(code)", store.outbox.first?.uncertainty == code && store.outbox.first?.failure == nil && store.reachable == nil &&
        store.connectionObservation == (code == "missing_credentials" ? .unverified : .hostReply(code: code))))
    }
    store.pendingSubmission = nil
    store.runId = "first"; store.prompt = "same prompt"; store.lifecycle = .settled
    checks.append(("drain.blocksReset", !store.resetRun()))
    store.terminalDrainCompleted = true
    store.output = [.init(id: 1, kind: "output", text: "tail")]
    store.archiveActiveTurnIfNeeded()
    checks.append(("completed.noDuplicate", store.completedTurns(for: identity).isEmpty))
    checks.append(("completed.resetAccepted", store.resetRun()))
    checks.append(("completed.tailRetained", store.completedTurns(for: identity).first?.output.last?.text == "tail"))
    store.runId = "second"; store.prompt = "same prompt"; store.lifecycle = .settled
    store.terminalDrainCompleted = true; store.archiveActiveTurnIfNeeded(); _ = store.resetRun()
    checks.append(("completed.repeatedPromptPreserved", store.completedTurns(for: identity).count == 2))
    store.completedLiveTurns[identity] = [.init(id: "ledger-old", runId: "ledger-old", prompt: "continue",
      attachments: [], lifecycle: .settled, output: [.init(id: 1, kind: "output", text: "previous reply")],
      resultSummary: nil, externalSessionId: nil, hostRunId: "host-old")]
    store.history = .loaded([.init(runId: "host-old", userText: "continue", items: [.init(kind: "output", text: "previous reply")])])
    checks.append(("completed.archiveReplacesLocal", store.completedTurns(for: identity).isEmpty))
    checks.append(("completed.chatKeepsReconciledLocal", store.completedTurns(for: identity, historyRendered: false).count == 1))
    store.detachedHostRunId = nil
    checks.append(("detached.promptAloneCannotHideOutput", !store.detachedTurnInHistory))
    store.detachedHostRunId = "host-new"
    checks.append(("detached.differentRunPreserved", !store.detachedTurnInHistory))
    store.detachedHostRunId = "host-old"
    checks.append(("detached.sameRunDeduplicated", store.detachedTurnInHistory))
    store.chosenProvider = .init(id: "codex", label: "Codex", available: true, modelId: nil,
      permissions: [.init(id: "default", label: "Default", description: "Ask")])
    store.restoredControlErrors[.model] = "missing"
    store.choosePermission("default")
    checks.append(("recovery.permissionCannotReplaceModel", !store.controlsReady))
    store.chooseEffort(nil)
    checks.append(("recovery.effortCannotReplaceModel", !store.controlsReady))
    store.chooseModel(nil)
    checks.append(("recovery.explicitModelChoice", store.controlsReady))
    // Exercise the actual shared projection, including the action wiring. No
    // relay calls: the action is the screen's confirmation, not stopRun itself.
    store.runId = "status-fixture"
    var stopConfirmations = 0
    func status() -> SessionStatusLine? {
      SessionStatusLine.focusedRun(store, onAnswer: {}, onStop: { stopConfirmations += 1 })
    }
    // D1: a queued run repeats the host's slot, and says so when it is held.
    store.queuePosition = 3
    store.queueHeld = false
    store.lifecycle = .queued
    checks.append(("status.queuedSlot", status()?.text == "第 3 位，排队中，等前一轮结束"))
    store.queuePosition = nil
    checks.append(("status.queuedNoSlot", status()?.text == "排队中，等前一轮结束"))
    store.queueHeld = true
    checks.append(("status.queuedHeld", status()?.text == "排队中，已挂起，需在 Mac 上确认"))
    store.queueHeld = false
    for (lifecycle, text) in [(Lifecycle.submitting, "发送中"), (.queued, "排队中，等前一轮结束"),
                              (.recorded, "等待开始"), (.dispatched, "等待开始"), (.running, "运行中")] {
      store.lifecycle = lifecycle
      checks.append(("status.\(lifecycle.rawValue)", status()?.text == text))
    }
    store.stopError = "停止请求结果未知，可再次点击停止"
    let failedStop = status()
    failedStop?.action?.perform()
    checks.append(("status.failedStopRetainsConfirmation", failedStop?.text == store.stopError && stopConfirmations == 1))
    store.stopError = nil
    store.observationReconnecting = true
    status()?.action?.perform()
    checks.append(("status.reconnectingRetainsStop", stopConfirmations == 2))
    store.observationReconnecting = false
    store.stopRequested = true
    checks.append(("status.stopping", status()?.text == "正在停止，等待 Agent 实际结束" && status()?.action == nil))
    store.stopRequested = false
    store.lifecycle = .settled
    checks.append(("status.settledIsSilent", status() == nil))
    checks.append(("outcome.normalFinishSilent", TurnOutcomeNote(lifecycle: .settled, hasOutput: true) == nil))
    for lifecycle in [Lifecycle.settled, .failed, .cancelled] {
      checks.append(("outcome.\(lifecycle.rawValue)MissingOutput",
                     TurnOutcomeNote(lifecycle: lifecycle, hasOutput: false)?.text.contains("未读取到输出") == true))
    }
    checks.append(("outcome.truncationVisible", TurnOutcomeNote(lifecycle: .settled, hasOutput: true, truncated: true)?.text.contains("截断") == true))
    return checks
  }

  // Isolated disk fixture for explicit recovery of an unconfirmed send: restart
  // keeps uncertainty paused, a nil ledger receipt is honest, retry reuses the
  // intentId and discard returns the prompt without leaving the session busy.
  static func selfTestUncertainSendRecovery(directory: URL) async throws -> [(String, Bool)] {
    let suite = "ScryUncertainRecovery.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    defer { defaults.removePersistentDomain(forName: suite) }
    let connections = RemoteConnectionStore(defaults: defaults)
    let connection = RemoteConnection(relayHost: "fixture.invalid", relayPort: 443, relayTLS: "system",
      hostId: "host-uncertain", anchorPEM: "anchor", deviceId: "grant")
    connections.save(connection)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let identity = SessionIdentity.opened(providerId: "pi", cwd: "/repo", externalSessionId: "session")
    let routing = RemoteRunClient.Routing(cwd: "/repo", providerId: "pi", agentProfileId: nil, prompt: "keep original prompt")
    let pending = PendingSubmission(intentId: "uncertain-intent", routing: routing, identity: identity,
                                    uncertainty: "delivery_attempted", attempted: true)
    func markReconciledUnrecorded(_ store: RemoteRunStore, intentId: String) async {
      store.intentStatusFixture = { _ in nil }
      store.reconcileUncertain(intentId: intentId)
      await store.deliveryTasks[intentId]?.value
    }
    let store = RemoteRunStore(connections: connections, stateDirectory: directory)
    store.outbox = [pending]
    guard store.persistOutbox([pending]),
          store.saveRecoveryCheckpoint(intentId: pending.intentId, routing: routing, identity: identity, runId: nil) else {
      throw CocoaError(.fileWriteUnknown)
    }
    // a) Restart after an attempted send keeps uncertainty paused; nothing auto-submits.
    let restarted = RemoteRunStore(connections: connections, stateDirectory: directory)
    var checks = [
      ("uncertain.restartKeepsUncertaintyPaused",
       restarted.outbox.first?.intentId == pending.intentId &&
       restarted.outbox.first?.uncertainty == "delivery_attempted" &&
       restarted.pendingSubmission?.intentId == pending.intentId &&
       restarted.hasUncertainSubmission && restarted.hasUnresolvedRun &&
       restarted.deliveryTasks.isEmpty)
    ]
    // b) A nil ledger status is not proof of non-execution: uncertainty stays and
    // the notice names both explicit choices.
    restarted.intentStatusFixture = { _ in nil }
    restarted.reconcileUncertain(intentId: pending.intentId)
    await restarted.deliveryTasks[pending.intentId]?.value
    checks.append(("uncertain.reconcileNilKeepsUncertainty",
      restarted.outbox.first?.uncertainty == "delivery_attempted" &&
      restarted.hasUncertainSubmission && restarted.pendingSubmission?.intentId == pending.intentId &&
      restarted.canDiscardUncertainSend(intentId: pending.intentId) &&
      restarted.submitError?.contains("重新发送") == true &&
      restarted.submitError?.contains("草稿") == true &&
      !(restarted.submitError ?? "").contains("未执行")))
    // c) Explicit retry keeps the same intentId, clears the pause and starts delivery.
    restarted.retryUncertainSend(intentId: pending.intentId)
    let retried = restarted.outbox.first(where: { $0.intentId == pending.intentId })
    checks.append(("uncertain.retryReusesIntentAndResumes",
      retried?.intentId == pending.intentId && retried?.uncertainty == nil && retried?.failure == nil &&
      retried?.attempted == true && restarted.pendingSubmission?.intentId == pending.intentId &&
      restarted.pendingSubmission?.uncertainty == nil && restarted.submitError == nil &&
      !restarted.reconciledUnrecordedIntents.contains(pending.intentId) &&
      !restarted.canDiscardUncertainSend(intentId: pending.intentId) &&
      !restarted.observationInterrupted && restarted.deliveryTasks[pending.intentId] != nil))
    restarted.deliveryTasks[pending.intentId]?.cancel()
    restarted.deliveryTasks[pending.intentId] = nil
    // d) Explicit discard releases the focused pause, clears its recovery
    // checkpoint, and returns the original prompt for the draft.
    let discardDirectory = directory.appendingPathComponent("discard")
    try FileManager.default.createDirectory(at: discardDirectory, withIntermediateDirectories: true)
    let discardStore = RemoteRunStore(connections: connections, stateDirectory: discardDirectory)
    discardStore.outbox = [pending]
    guard discardStore.persistOutbox([pending]),
          discardStore.saveRecoveryCheckpoint(intentId: pending.intentId, routing: routing, identity: identity, runId: nil) else {
      throw CocoaError(.fileWriteUnknown)
    }
    discardStore.pendingSubmission = pending
    discardStore.activeSessionIdentity = identity
    discardStore.activeRouting = routing
    discardStore.prompt = routing.prompt
    discardStore.lifecycle = .submitting
    discardStore.observationInterrupted = true
    discardStore.submitError = Self.uncertainRecoveryNotice
    let savedBeforeReconcile = (try? Data(contentsOf: discardStore.outboxURL!))
      .flatMap { try? JSONDecoder().decode(OutboxFile.self, from: $0) }
    let unverifiedPrompt = discardStore.discardUncertainSend(intentId: pending.intentId)
    checks.append(("uncertain.discardRequiresVerifiedUnrecorded",
      !discardStore.canDiscardUncertainSend(intentId: pending.intentId) &&
      unverifiedPrompt == nil &&
      discardStore.outbox.map(\.intentId) == [pending.intentId] &&
      discardStore.pendingSubmission?.intentId == pending.intentId &&
      discardStore.lifecycle == .submitting &&
      savedBeforeReconcile?.items.first?.uncertainty == "delivery_attempted" &&
      discardStore.recoveryURL.map { FileManager.default.fileExists(atPath: $0.path) } == true))
    await markReconciledUnrecorded(discardStore, intentId: pending.intentId)
    let discardAllowed = discardStore.canDiscardUncertainSend(intentId: pending.intentId)
    let recovered = discardStore.discardUncertainSend(intentId: pending.intentId)
    checks.append(("uncertain.discardReleasesAndReturnsPrompt",
      discardAllowed &&
      recovered?.prompt == routing.prompt && recovered?.attachments == routing.attachments &&
      !discardStore.reconciledUnrecordedIntents.contains(pending.intentId) &&
      discardStore.outbox.isEmpty &&
      discardStore.pendingSubmission == nil && !discardStore.hasUnresolvedRun &&
      discardStore.submitError == nil && !discardStore.observationInterrupted &&
      discardStore.recoveryURL.map { !FileManager.default.fileExists(atPath: $0.path) } == true))
    checks.append(("uncertain.discardIsExplicitOnly",
      discardStore.discardUncertainSend(intentId: pending.intentId) == nil))
    // After verification, a background uncertain entry remains explicitly
    // discardable and returns its complete attachments. Discarding it must not
    // clear the focused conversation's own uncertainty recovery notice.
    let attachment = RemoteRunClient.Attachment(kind: .text, name: "note.txt", mimeType: "text/plain",
                                                dataBase64: "cmF3", size: 3)
    let attachmentRouting = RemoteRunClient.Routing(cwd: "/repo", providerId: "pi", agentProfileId: nil,
                                                    prompt: "keep prompt with attachment", attachments: [attachment])
    let attachmentPending = PendingSubmission(intentId: "uncertain-with-attachment", routing: attachmentRouting,
                                              identity: identity, uncertainty: "delivery_attempted", attempted: true)
    let focusedPending = PendingSubmission(intentId: "focused-uncertain", routing: routing,
                                           identity: identity, uncertainty: "delivery_attempted", attempted: true)
    // Block only the outbox write. The focused checkpoint can still be read and removed.
    let writeFailureDirectory = directory.appendingPathComponent("discard-outbox-failure")
    let writeFailure = RemoteRunStore(connections: connections, stateDirectory: writeFailureDirectory)
    writeFailure.outbox = [attachmentPending, focusedPending]
    writeFailure.pendingSubmission = attachmentPending
    guard writeFailure.persistOutbox(writeFailure.outbox),
          writeFailure.saveRecoveryCheckpoint(intentId: attachmentPending.intentId, routing: attachmentRouting,
                                              identity: identity, runId: nil),
          let receiptURL = writeFailure.recoveryURL, let queueURL = writeFailure.outboxURL else {
      throw CocoaError(.fileWriteUnknown)
    }
    await markReconciledUnrecorded(writeFailure, intentId: attachmentPending.intentId)
    let checkpointBytes = try Data(contentsOf: receiptURL)
    let savedQueue = queueURL.appendingPathExtension("held")
    try FileManager.default.moveItem(at: queueURL, to: savedQueue)
    try FileManager.default.createDirectory(at: queueURL, withIntermediateDirectories: false)
    let failedDiscard = writeFailure.discardUncertainSend(intentId: attachmentPending.intentId)
    try FileManager.default.removeItem(at: queueURL)
    try FileManager.default.moveItem(at: savedQueue, to: queueURL)
    let retained = (try? Data(contentsOf: receiptURL)) == checkpointBytes
    let afterFailure = RemoteRunStore(connections: connections, stateDirectory: writeFailureDirectory)
    checks.append(("uncertain.discardOutboxFailureKeepsFocusedCheckpoint",
      failedDiscard == nil && retained && writeFailure.outbox == [attachmentPending, focusedPending] &&
      writeFailure.pendingSubmission == attachmentPending && writeFailure.canDiscardUncertainSend(intentId: attachmentPending.intentId) &&
      afterFailure.pendingSubmission == attachmentPending && afterFailure.outbox == [attachmentPending, focusedPending] &&
      afterFailure.activeSessionIdentity == identity && afterFailure.activeRouting == attachmentRouting &&
      afterFailure.hasUncertainSubmission && afterFailure.deliveryTasks.isEmpty))
    await markReconciledUnrecorded(afterFailure, intentId: attachmentPending.intentId)
    let retriedDiscard = afterFailure.discardUncertainSend(intentId: attachmentPending.intentId)
    let afterRetry = RemoteRunStore(connections: connections, stateDirectory: writeFailureDirectory)
    checks.append(("uncertain.discardRetryNeverRevivesReleasedMessage",
      retriedDiscard?.prompt == attachmentRouting.prompt && retriedDiscard?.attachments == [attachment] &&
      afterRetry.pendingSubmission == nil && afterRetry.outbox == [focusedPending] && afterRetry.deliveryTasks.isEmpty &&
      !FileManager.default.fileExists(atPath: receiptURL.path)))
    for protectedName in ["outbox", "checkpoint"] {
      let root = directory.appendingPathComponent("discard-protected-" + protectedName)
      let protected = RemoteRunStore(connections: connections, stateDirectory: root)
      protected.pendingSubmission = attachmentPending
      protected.outbox = [attachmentPending]
      guard protected.persistOutbox(protected.outbox),
            protected.saveRecoveryCheckpoint(intentId: attachmentPending.intentId, routing: attachmentRouting,
                                             identity: identity, runId: nil),
            let checkpointURL = protected.recoveryURL, let outboxURL = protected.outboxURL else {
        throw CocoaError(.fileWriteUnknown)
      }
      await markReconciledUnrecorded(protected, intentId: attachmentPending.intentId)
      let locked = protectedName == "outbox" ? outboxURL : checkpointURL
      try FileManager.default.setAttributes([.immutable: true], ofItemAtPath: locked.path)
      let result = protected.discardUncertainSend(intentId: attachmentPending.intentId)
      try FileManager.default.setAttributes([.immutable: false], ofItemAtPath: locked.path)
      let diskOutbox = try? JSONDecoder().decode(OutboxFile.self, from: Data(contentsOf: outboxURL))
      let reopened = RemoteRunStore(connections: connections, stateDirectory: root)
      checks.append(("uncertain.discardProtectedFileKeepsBothRecords." + protectedName,
        result == nil && protected.outbox == [attachmentPending] && diskOutbox?.items == [attachmentPending] &&
        reopened.pendingSubmission == attachmentPending && reopened.hasUncertainSubmission &&
        reopened.deliveryTasks.isEmpty))
    }
    // Kill point after the outbox commit and before the checkpoint unlink.
    let interruptedDirectory = directory.appendingPathComponent("discard-interrupted")
    let interrupted = RemoteRunStore(connections: connections, stateDirectory: interruptedDirectory)
    guard interrupted.persistOutbox([attachmentPending]),
          interrupted.saveRecoveryCheckpoint(intentId: attachmentPending.intentId, routing: attachmentRouting,
                                             identity: identity, runId: nil),
          interrupted.persistOutbox([]) else { throw CocoaError(.fileWriteUnknown) }
    let resumed = RemoteRunStore(connections: connections, stateDirectory: interruptedDirectory)
    resumed.wakeDelivery()
    checks.append(("uncertain.discardInterruptionRecoversPaused",
      resumed.pendingSubmission?.intentId == attachmentPending.intentId && resumed.activeRouting == attachmentRouting &&
      resumed.hasUncertainSubmission && resumed.outbox.count == 1 && resumed.deliveryTasks.isEmpty &&
      !resumed.canDiscardUncertainSend(intentId: attachmentPending.intentId)))
    let backgroundDirectory = directory.appendingPathComponent("background")
    try FileManager.default.createDirectory(at: backgroundDirectory, withIntermediateDirectories: true)
    let backgroundStore = RemoteRunStore(connections: connections, stateDirectory: backgroundDirectory)
    backgroundStore.outbox = [focusedPending, attachmentPending]
    guard backgroundStore.persistOutbox([focusedPending, attachmentPending]) else {
      throw CocoaError(.fileWriteUnknown)
    }
    backgroundStore.pendingSubmission = focusedPending
    backgroundStore.submitError = Self.uncertainRecoveryNotice
    await markReconciledUnrecorded(backgroundStore, intentId: attachmentPending.intentId)
    let backgroundAllowed = backgroundStore.canDiscardUncertainSend(intentId: attachmentPending.intentId)
    let backgroundRecovered = backgroundStore.discardUncertainSend(intentId: attachmentPending.intentId)
    checks.append(("uncertain.discardBackgroundReturnsPrompt",
      backgroundAllowed &&
      backgroundRecovered?.prompt == attachmentRouting.prompt &&
      backgroundRecovered?.attachments == [attachment] &&
      backgroundStore.outbox.map(\.intentId) == [focusedPending.intentId] &&
      backgroundStore.pendingSubmission?.intentId == focusedPending.intentId &&
      backgroundStore.submitError == Self.uncertainRecoveryNotice))
    // Background verification (nil or failure) and discard must not overwrite
    // or clear an unrelated error owned by the focused run.
    let focusedErrorDirectory = directory.appendingPathComponent("background-preserves-focused-error")
    try FileManager.default.createDirectory(at: focusedErrorDirectory, withIntermediateDirectories: true)
    let focusedErrorStore = RemoteRunStore(connections: connections, stateDirectory: focusedErrorDirectory)
    let focusedObservedPending = PendingSubmission(intentId: "focused-observed", routing: routing,
                                                   identity: identity, uncertainty: "delivery_attempted", attempted: true)
    let failingCheckPending = PendingSubmission(intentId: "background-failing-check", routing: attachmentRouting,
                                                identity: identity, uncertainty: "delivery_attempted", attempted: true)
    focusedErrorStore.outbox = [focusedObservedPending, attachmentPending, failingCheckPending]
    guard focusedErrorStore.persistOutbox([focusedObservedPending, attachmentPending, failingCheckPending]) else {
      throw CocoaError(.fileWriteUnknown)
    }
    let focusedObservationError = "观察失败：中继已关闭"
    focusedErrorStore.pendingSubmission = focusedObservedPending
    focusedErrorStore.submitError = focusedObservationError
    await markReconciledUnrecorded(focusedErrorStore, intentId: attachmentPending.intentId)
    let errorAfterNilReconcile = focusedErrorStore.submitError
    focusedErrorStore.intentStatusFixture = { _ in throw CocoaError(.fileReadUnknown) }
    focusedErrorStore.reconcileUncertain(intentId: failingCheckPending.intentId)
    await focusedErrorStore.deliveryTasks[failingCheckPending.intentId]?.value
    let errorAfterFailedReconcile = focusedErrorStore.submitError
    let focusedBackgroundAllowed = focusedErrorStore.canDiscardUncertainSend(intentId: attachmentPending.intentId)
    let focusedBackgroundDiscard = focusedErrorStore.discardUncertainSend(intentId: attachmentPending.intentId)
    checks.append(("uncertain.backgroundReconcileAndDiscardPreserveFocusedError",
      errorAfterNilReconcile == focusedObservationError &&
      errorAfterFailedReconcile == focusedObservationError &&
      focusedBackgroundAllowed &&
      focusedBackgroundDiscard?.prompt == attachmentRouting.prompt &&
      focusedBackgroundDiscard?.attachments == [attachment] &&
      focusedErrorStore.outbox.map(\.intentId) == [focusedObservedPending.intentId, failingCheckPending.intentId] &&
      focusedErrorStore.pendingSubmission?.intentId == focusedObservedPending.intentId &&
      focusedErrorStore.submitError == focusedObservationError))
    // deliveryFinished updates the outbox copy's uncertainty but leaves the
    // pendingSubmission copy stale. Background discard must still preserve the
    // focused notice by checking outbox-backed hasUncertainSubmission.
    let deliveryRegressionDirectory = directory.appendingPathComponent("background-delivery-uncertainty")
    try FileManager.default.createDirectory(at: deliveryRegressionDirectory, withIntermediateDirectories: true)
    let deliveryRegressionStore = RemoteRunStore(connections: connections, stateDirectory: deliveryRegressionDirectory)
    let staleFocusedPending = PendingSubmission(intentId: "focused-stale", routing: routing, identity: identity)
    deliveryRegressionStore.outbox = [staleFocusedPending, attachmentPending]
    guard deliveryRegressionStore.persistOutbox([staleFocusedPending, attachmentPending]) else {
      throw CocoaError(.fileWriteUnknown)
    }
    deliveryRegressionStore.pendingSubmission = staleFocusedPending
    deliveryRegressionStore.deliveryFinished(staleFocusedPending, result: .uncertain("delivery_attempted"),
      client: RemoteRunClient(connection: connection))
    let staleFocusedUncertainty = deliveryRegressionStore.pendingSubmission?.uncertainty == nil &&
      deliveryRegressionStore.hasUncertainSubmission
    await markReconciledUnrecorded(deliveryRegressionStore, intentId: attachmentPending.intentId)
    let deliveryBackgroundAllowed = deliveryRegressionStore.canDiscardUncertainSend(intentId: attachmentPending.intentId)
    let deliveryBackgroundRecovered = deliveryRegressionStore.discardUncertainSend(intentId: attachmentPending.intentId)
    checks.append(("uncertain.discardBackgroundKeepsFocusedOutboxUncertaintyError",
      staleFocusedUncertainty && deliveryBackgroundAllowed &&
      deliveryBackgroundRecovered?.prompt == attachmentRouting.prompt &&
      deliveryBackgroundRecovered?.attachments == [attachment] &&
      deliveryRegressionStore.outbox.map(\.intentId) == [staleFocusedPending.intentId] &&
      deliveryRegressionStore.outbox.first?.uncertainty == "delivery_attempted" &&
      deliveryRegressionStore.pendingSubmission?.intentId == staleFocusedPending.intentId &&
      deliveryRegressionStore.submitError == Self.uncertainRecoveryNotice))
    // A corrupt checkpoint must not survive discard and revive the entry on relaunch.
    let corruptDirectory = directory.appendingPathComponent("corrupt")
    try FileManager.default.createDirectory(at: corruptDirectory, withIntermediateDirectories: true)
    let corruptStore = RemoteRunStore(connections: connections, stateDirectory: corruptDirectory)
    corruptStore.outbox = [pending]
    guard corruptStore.persistOutbox([pending]), let corruptRecovery = corruptStore.recoveryURL else {
      throw CocoaError(.fileWriteUnknown)
    }
    try Data("not a checkpoint".utf8).write(to: corruptRecovery)
    corruptStore.pendingSubmission = pending
    await markReconciledUnrecorded(corruptStore, intentId: pending.intentId)
    let corruptPrompt = corruptStore.discardUncertainSend(intentId: pending.intentId)
    checks.append(("uncertain.discardRemovesCorruptCheckpoint",
      corruptPrompt?.prompt == routing.prompt && corruptPrompt?.attachments == routing.attachments &&
      corruptStore.outbox.isEmpty &&
      corruptStore.pendingSubmission == nil && !FileManager.default.fileExists(atPath: corruptRecovery.path)))
    // If the checkpoint cannot be removed, discard keeps the outbox entry and
    // surfaces the failure instead of losing consistency.
    let blockedDirectory = directory.appendingPathComponent("blocked-checkpoint")
    try FileManager.default.createDirectory(at: blockedDirectory, withIntermediateDirectories: true)
    let blockedStore = RemoteRunStore(connections: connections, stateDirectory: blockedDirectory)
    blockedStore.outbox = [pending]
    guard blockedStore.persistOutbox([pending]), let blockedRecovery = blockedStore.recoveryURL else {
      throw CocoaError(.fileWriteUnknown)
    }
    try Data("not a checkpoint".utf8).write(to: blockedRecovery)
    blockedStore.pendingSubmission = pending
    await markReconciledUnrecorded(blockedStore, intentId: pending.intentId)
    let blockedAllowed = blockedStore.canDiscardUncertainSend(intentId: pending.intentId)
    try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: blockedDirectory.path)
    let blockedPrompt = blockedStore.discardUncertainSend(intentId: pending.intentId)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: blockedDirectory.path)
    checks.append(("uncertain.discardKeepsOutboxWhenCheckpointCannotBeRemoved",
      blockedAllowed && blockedPrompt == nil && blockedStore.outbox.count == 1 &&
      blockedStore.pendingSubmission?.intentId == pending.intentId &&
      FileManager.default.fileExists(atPath: blockedRecovery.path) &&
      (blockedStore.submitError ?? "").contains("无法清除恢复记录")))
    // Background discards must not delete a corrupt or unreadable checkpoint
    // that may belong to another focused run; fail closed and keep both entries.
    let backgroundCorruptDirectory = directory.appendingPathComponent("background-corrupt-checkpoint")
    try FileManager.default.createDirectory(at: backgroundCorruptDirectory, withIntermediateDirectories: true)
    let backgroundCorruptStore = RemoteRunStore(connections: connections, stateDirectory: backgroundCorruptDirectory)
    backgroundCorruptStore.outbox = [focusedPending, pending]
    guard backgroundCorruptStore.persistOutbox([focusedPending, pending]),
          let backgroundCorruptRecovery = backgroundCorruptStore.recoveryURL else {
      throw CocoaError(.fileWriteUnknown)
    }
    let corruptBytes = Data("not a checkpoint".utf8)
    try corruptBytes.write(to: backgroundCorruptRecovery)
    backgroundCorruptStore.pendingSubmission = focusedPending
    await markReconciledUnrecorded(backgroundCorruptStore, intentId: pending.intentId)
    let backgroundCorruptAllowed = backgroundCorruptStore.canDiscardUncertainSend(intentId: pending.intentId)
    let backgroundCorruptPrompt = backgroundCorruptStore.discardUncertainSend(intentId: pending.intentId)
    checks.append(("uncertain.discardBackgroundKeepsCorruptCheckpoint",
      backgroundCorruptAllowed && backgroundCorruptPrompt == nil &&
      backgroundCorruptStore.outbox.map(\.intentId) == [focusedPending.intentId, pending.intentId] &&
      backgroundCorruptStore.pendingSubmission?.intentId == focusedPending.intentId &&
      FileManager.default.fileExists(atPath: backgroundCorruptRecovery.path) &&
      (try? Data(contentsOf: backgroundCorruptRecovery)) == corruptBytes))
    let backgroundUnreadableDirectory = directory.appendingPathComponent("background-unreadable-checkpoint")
    try FileManager.default.createDirectory(at: backgroundUnreadableDirectory, withIntermediateDirectories: true)
    let backgroundUnreadableStore = RemoteRunStore(connections: connections, stateDirectory: backgroundUnreadableDirectory)
    backgroundUnreadableStore.outbox = [focusedPending, pending]
    guard backgroundUnreadableStore.persistOutbox([focusedPending, pending]),
          let backgroundUnreadableRecovery = backgroundUnreadableStore.recoveryURL else {
      throw CocoaError(.fileWriteUnknown)
    }
    let unreadableBytes = Data("{\"version\":1}".utf8)
    try unreadableBytes.write(to: backgroundUnreadableRecovery)
    try FileManager.default.setAttributes([.posixPermissions: 0o000],
                                          ofItemAtPath: backgroundUnreadableRecovery.path)
    backgroundUnreadableStore.pendingSubmission = focusedPending
    await markReconciledUnrecorded(backgroundUnreadableStore, intentId: pending.intentId)
    let backgroundUnreadableAllowed = backgroundUnreadableStore.canDiscardUncertainSend(intentId: pending.intentId)
    let backgroundUnreadablePrompt = backgroundUnreadableStore.discardUncertainSend(intentId: pending.intentId)
    try FileManager.default.setAttributes([.posixPermissions: 0o600],
                                          ofItemAtPath: backgroundUnreadableRecovery.path)
    checks.append(("uncertain.discardBackgroundKeepsUnreadableCheckpoint",
      backgroundUnreadableAllowed && backgroundUnreadablePrompt == nil &&
      backgroundUnreadableStore.outbox.map(\.intentId) == [focusedPending.intentId, pending.intentId] &&
      backgroundUnreadableStore.pendingSubmission?.intentId == focusedPending.intentId &&
      FileManager.default.fileExists(atPath: backgroundUnreadableRecovery.path) &&
      (try? Data(contentsOf: backgroundUnreadableRecovery)) == unreadableBytes))
    // A focused entry may clear corrupt JSON, but an unreadable checkpoint still
    // fails closed and is preserved.
    let focusedUnreadableDirectory = directory.appendingPathComponent("focused-unreadable-checkpoint")
    try FileManager.default.createDirectory(at: focusedUnreadableDirectory, withIntermediateDirectories: true)
    let focusedUnreadableStore = RemoteRunStore(connections: connections, stateDirectory: focusedUnreadableDirectory)
    focusedUnreadableStore.outbox = [pending]
    guard focusedUnreadableStore.persistOutbox([pending]),
          let focusedUnreadableRecovery = focusedUnreadableStore.recoveryURL else {
      throw CocoaError(.fileWriteUnknown)
    }
    try unreadableBytes.write(to: focusedUnreadableRecovery)
    try FileManager.default.setAttributes([.posixPermissions: 0o000],
                                          ofItemAtPath: focusedUnreadableRecovery.path)
    focusedUnreadableStore.pendingSubmission = pending
    await markReconciledUnrecorded(focusedUnreadableStore, intentId: pending.intentId)
    let focusedUnreadableAllowed = focusedUnreadableStore.canDiscardUncertainSend(intentId: pending.intentId)
    let focusedUnreadablePrompt = focusedUnreadableStore.discardUncertainSend(intentId: pending.intentId)
    try FileManager.default.setAttributes([.posixPermissions: 0o600],
                                          ofItemAtPath: focusedUnreadableRecovery.path)
    checks.append(("uncertain.discardFocusedKeepsUnreadableCheckpoint",
      focusedUnreadableAllowed && focusedUnreadablePrompt == nil &&
      focusedUnreadableStore.outbox.map(\.intentId) == [pending.intentId] &&
      focusedUnreadableStore.pendingSubmission?.intentId == pending.intentId &&
      FileManager.default.fileExists(atPath: focusedUnreadableRecovery.path) &&
      (try? Data(contentsOf: focusedUnreadableRecovery)) == unreadableBytes))
    // F2: retry with no usable client must keep the uncertainty pause intact
    // instead of clearing it and getting stuck in .submitting.
    let unavailableSuite = "ScryUncertainUnavailable.\(UUID().uuidString)"
    let unavailableDefaults = UserDefaults(suiteName: unavailableSuite)!
    defer { unavailableDefaults.removePersistentDomain(forName: unavailableSuite) }
    let unavailableConnections = RemoteConnectionStore(defaults: unavailableDefaults)
    unavailableConnections.save(connection)
    let unavailableDirectory = directory.appendingPathComponent("unavailable")
    try FileManager.default.createDirectory(at: unavailableDirectory, withIntermediateDirectories: true)
    let unavailableStore = RemoteRunStore(connections: unavailableConnections, stateDirectory: unavailableDirectory)
    unavailableStore.outbox = [pending]
    guard unavailableStore.persistOutbox([pending]) else { throw CocoaError(.fileWriteUnknown) }
    unavailableStore.pendingSubmission = pending
    unavailableStore.activeSessionIdentity = identity
    unavailableStore.activeRouting = routing
    unavailableStore.prompt = routing.prompt
    unavailableStore.lifecycle = .unknown
    unavailableStore.observationInterrupted = true
    unavailableConnections.clear()
    unavailableStore.retryUncertainSend(intentId: pending.intentId)
    let savedUncertain = (try? Data(contentsOf: unavailableStore.outboxURL!))
      .flatMap { try? JSONDecoder().decode(OutboxFile.self, from: $0) }
    checks.append(("uncertain.retryWithoutClientKeepsUncertainty",
      unavailableStore.outbox.first?.uncertainty == "delivery_attempted" &&
      unavailableStore.pendingSubmission?.intentId == pending.intentId &&
      unavailableStore.pendingSubmission?.uncertainty == "delivery_attempted" &&
      unavailableStore.lifecycle == .unknown && unavailableStore.hasUncertainSubmission &&
      unavailableStore.hasUnresolvedRun && unavailableStore.deliveryTasks[pending.intentId] == nil &&
      savedUncertain?.items.first?.uncertainty == "delivery_attempted" &&
      (unavailableStore.submitError ?? "").contains("无法重新发送")))
    checks += try await selfTestDraftRecovery(directory: directory.appendingPathComponent("drafts"),
                                              connections: connections, identity: identity)
    return checks
  }
}
#endif
