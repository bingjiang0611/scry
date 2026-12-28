import Foundation
import RemoteTransport

#if DEBUG
@MainActor
private final class ProjectHistorySource: ProjectChatSource {
  let root = UUID().uuidString.lowercased()
  var error: G0Transport.RunError?
  var olderError: Error?
  var roots: [String?] = []
  var gate: RemoteRunStore.CatalogTestGate?
  let first = G0Transport.RunHistoryTurn(runId: "trace", userText: "same", items: [.init(kind: "output", text: "first")])
  let next = G0Transport.RunHistoryTurn(runId: "next", userText: "same", items: [.init(kind: "output", text: "next")])
  var latest: G0Transport.RunHistoryTurnsPage

  init() {
    latest = .init(turns: [first], offset: 0, totalTurns: 1, hasOlder: false, snapshot: "one",
                   source: "managed_conversation", completeness: "complete")
  }

  func projectChat(cwd: String, rootId: String?) async throws -> G0Transport.ProjectChatSnapshot {
    roots.append(rootId)
    if let error { throw error }
    return .init(cwd: cwd, rootId: root, providerId: "rotom", tasks: [], hasMore: false)
  }

  func projectHistory(cwd: String, target: G0Transport.ProjectChatTarget,
                      before: Int?) async throws -> G0Transport.RunHistoryTurnsPage {
    guard let before else { return latest }
    if let olderError { throw olderError }
    let page = latest
    if let gate { await gate.pause() }
    guard before == 1 else { throw ProjectChatFailure.historyChanged }
    return .init(turns: [first], offset: 0, totalTurns: page.totalTurns, hasOlder: false, snapshot: page.snapshot,
                 source: "managed_conversation", completeness: "partial")
  }
}

extension RemoteRunStore {
  private static func checkProjectReconnection(scope: ExecutionTargetScope, store: RemoteRunStore,
      checks: inout [(String, Bool)]) async {
    let location = ProjectChatRoute(scope: scope, cwd: "/repo", label: "repo", target: nil)
    let other = ExecutionTargetScope(gatewayHostId: scope.gatewayHostId, targetId: scope.targetId ?? "other",
      binding: "different", hostId: scope.hostId, label: scope.label, gatewayIdentity: scope.gatewayIdentity)
    let source = ProjectHistorySource()
    let reader = ProjectChatReader(location: location)
    func reconnect(_ route: ProjectChatRoute) async {
      await reader.refresh(using: source, open: false, includeHistory: false, reconnectingAt: route)
    }
    await reconnect(location)
    await reader.refresh(using: nil, open: true, includeHistory: true)
    await reader.refresh(using: source, open: false, includeHistory: true)
    await reconnect(.init(scope: other, cwd: location.cwd, label: location.label, target: nil))
    await reconnect(.init(scope: scope, cwd: "/other", label: location.label, target: nil))
    checks.append(("project.openOnlyOnSameReconnect", source.roots.isEmpty && reader.failure == .unpaired))
    await reconnect(location)
    checks.append(("project.firstPairingRecoversOpen", source.roots == [nil] &&
      reader.rootId == source.root && reader.history?.turns == [source.first] && reader.failure == nil))
    await reader.refresh(using: nil, open: false, includeHistory: true)
    await reconnect(location)
    checks.append(("project.reconnectPinsExistingRoot", source.roots == [nil, source.root] && reader.failure == nil))
    let offline = ProjectChatReader(location: location)
    store.recordSuccess()
    let previous = store.projectConnectionRevision
    source.roots = []
    source.error = .host(code: "execution_target_offline")
    await offline.refresh(using: source, open: true, includeHistory: true)
    source.error = nil
    await offline.refresh(using: source, open: false, includeHistory: true)
    let noPush = source.roots.count == 1 && offline.failure == .disconnected
    store.recordSuccess()
    if previous != store.projectConnectionRevision, store.projectConnectionRevision != nil, offline.waitingForConnection {
      await offline.refresh(using: source, open: false, includeHistory: true, reconnectingAt: location)
    }
    checks.append(("project.newSuccessWhileAlreadyReachable", previous != nil && store.connectionObservation == .reachable &&
      offline.failure == nil && offline.rootId == source.root))
    checks.append(("project.firstDisconnectRecoversOpen", noPush && source.roots == [nil, nil] &&
      offline.rootId == source.root && offline.history?.turns == [source.first]))
    source.error = .host(code: "grant_revoked")
    await offline.refresh(using: source, open: true, includeHistory: true)
    let before = source.roots.count
    source.error = nil
    await offline.refresh(using: nil, open: false, includeHistory: true)
    await offline.refresh(using: source, open: false, includeHistory: true, reconnectingAt: location)
    checks.append(("project.reconnectRespectsRevocation", source.roots.count == before &&
      offline.failure == .revoked && offline.history == nil))
  }

  private static func checkProjectPages(_ checks: inout [(String, Bool)]) throws {
    let cases: [(String, [Int])] = [("complete", []), ("newest", [2]), ("middle", [1]), ("oldest", [0]), ("legacy", [0, 1, 2])]
    for (name, gaps) in cases {
      func page(_ offset: Int) -> G0Transport.RunHistoryTurnsPage {
        .init(turns: [.init(runId: "trace-\(offset)", userText: "same", items: [])],
              offset: offset, totalTurns: 3, hasOlder: offset > 0, snapshot: "version",
              source: "managed_conversation", completeness: "partial", pageComplete: gaps.contains(offset) ? nil : true)
      }
      var history = ProjectChatHistory(latest: page(2))
      let first = history.partial
      try history.prepend(page(1))
      let middle = history.partial
      try history.prepend(page(0))
      checks.append(("project.pageEvidence.\(name)", first && middle && history.partial == !gaps.isEmpty))
    }
  }

  static func checkProjectConversationHistory(directory: URL, connections: RemoteConnectionStore, disk: RemoteHistoryCache,
      scope: ExecutionTargetScope, checks: inout [(String, Bool)]) async {
    let source = ProjectHistorySource()
    let reader = ProjectChatReader(location: .init(scope: scope, cwd: "/repo", label: "repo", target: nil))
    let store = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: directory, targetScope: scope)
    await checkProjectReconnection(scope: scope, store: store, checks: &checks)
    await reader.refresh(using: source, open: true, includeHistory: true)
    store.activeSessionIdentity = .project(providerId: "rotom", cwd: "/repo",
      projectChat: .init(rootId: source.root, conversationId: source.root), scope: scope)
    store.runId = "ledger"
    store.liveHostRunId = "trace"
    store.prompt = "same"
    store.output = [.init(id: 1, kind: "output", text: "first")]
    store.lifecycle = .settled
    store.terminalDrainCompleted = true
    store.archiveActiveTurnIfNeeded()
    func timeline() -> [ProjectChatHistory.Entry] { reader.history?.entries(focused: store) ?? [] }
    checks.append(("project.archiveReplacesCompletedOutput", timeline() == [.history(0, source.first)] &&
      reader.history?.partial == false))
    let window = G0Transport.RunHistoryTurnsPage(turns: [source.next], offset: 1, totalTurns: 2, hasOlder: true,
      snapshot: "two", source: "managed_conversation", completeness: "partial")
    source.latest = window
    await reader.refresh(using: source, open: false, includeHistory: true)
    checks.append(("project.completedOutsideWindowStaysOut", timeline() == [.history(1, source.next)]))
    for issue in [ProjectChatFailure.disconnected, .invalidReply, .unpaired, .unavailable, .unsupported, .historyChanged] {
      source.olderError = issue
      let original = reader.session
      await reader.loadOlder(using: source)
      checks.append(("project.olderFailureKeepsLoadedTurns.\(issue)", original != nil && reader.session == original &&
        reader.failure == nil && reader.olderFailure == issue && reader.history?.turns == [source.next] && !reader.loadingOlder))
      await reader.refresh(using: source, open: false, includeHistory: true)
      checks.append(("project.sameWindowKeepsOlderFailure.\(issue)", reader.olderFailure == issue &&
        reader.history?.offset == 1 && reader.failure == nil))
    }
    for code in ["grant_revoked", "grant_expired", "unauthorized", "device_not_authorized",
                 "invalid_project_chat_target", "execution_target_binding_changed", "unknown_connection"] {
      let restricted = ProjectChatReader(location: reader.location)
      await restricted.refresh(using: source, open: true, includeHistory: true)
      source.olderError = G0Transport.RunError.host(code: code)
      await restricted.loadOlder(using: source)
      checks.append(("project.olderFailureClearsInvalidTarget.\(code)", restricted.session == nil &&
        restricted.history == nil && restricted.olderFailure == nil && restricted.failure != nil))
    }
    let newer = G0Transport.RunHistoryTurnsPage(turns: [source.next], offset: 1, totalTurns: 2, hasOlder: true,
      snapshot: "changed", source: "managed_conversation", completeness: "partial")
    source.latest = newer
    await reader.refresh(using: source, open: false, includeHistory: true)
    checks.append(("project.newWindowClearsOlderFailure", reader.olderFailure == nil && reader.history?.snapshot == "changed"))
    source.olderError = G0Transport.RunError.host(code: "project_chat_unavailable")
    await reader.loadOlder(using: source)
    checks.append(("project.olderHostFailureKeepsCursor", reader.olderFailure == .unavailable &&
      reader.history?.offset == 1 && reader.session != nil))
    source.olderError = nil
    await reader.loadOlder(using: source)
    checks.append(("project.successfulRetryClearsOlderFailure", reader.olderFailure == nil))
    checks.append(("project.olderArchiveAppearsOnceInOrder", timeline() == [.history(0, source.first), .history(1, source.next)]))
    let empty = G0Transport.RunHistoryTurnsPage(turns: [], offset: 0, totalTurns: 0, hasOlder: false,
      snapshot: "rewound", source: "managed_conversation", completeness: "complete")
    source.latest = empty
    await reader.refresh(using: source, open: false, includeHistory: true)
    checks.append(("project.rewindDoesNotReviveCompletedOutput", timeline().isEmpty))
    store.terminalDrainCompleted = false
    store.lifecycle = .running
    checks.append(("project.liveStreamCanPrecedeHostHistory", timeline() == [.focused(nil)]))
    let gap = G0Transport.RunHistoryTurn(runId: "trace", userText: "same", items: [])
    source.latest = .init(turns: [gap, source.next], offset: 0, totalTurns: 2, hasOlder: false,
      snapshot: "gap", source: "managed_conversation", completeness: "partial")
    await reader.refresh(using: source, open: false, includeHistory: true)
    store.lifecycle = .settled
    store.terminalDrainCompleted = true
    checks.append(("project.cacheFillsOnlyMatchingGapInPlace", timeline() == [.focused("same"), .history(1, source.next)]))

    func startOlder() async -> Task<Void, Never> {
      source.latest = window
      await reader.refresh(using: source, open: false, includeHistory: true)
      let gate = CatalogTestGate()
      source.gate = gate
      let task = Task { await reader.loadOlder(using: source) }
      await gate.waitForArrival()
      return task
    }
    let older = await startOlder()
    await reader.refresh(using: source, open: false, includeHistory: false)
    let pending = reader.loadingOlder
    await reader.refresh(using: source, open: false, includeHistory: true)
    await source.gate?.release()
    await older.value
    checks.append(("project.catalogRefreshKeepsOlderPage", pending && !reader.loadingOlder &&
      timeline() == [.history(0, source.first), .history(1, source.next)]))
    source.latest = empty
    await reader.refresh(using: source, open: false, includeHistory: true)
    let leaving = await startOlder()
    reader.invalidate()
    await source.gate?.release()
    await leaving.value
    checks.append(("project.dismissFencesOlderPage", reader.history?.offset == 1 && !reader.loadingOlder))
    let changed = await startOlder()
    source.latest = empty
    await reader.refresh(using: source, open: false, includeHistory: true)
    await source.gate?.release()
    await changed.value
    checks.append(("project.newSnapshotFencesOlderPage", reader.history?.turns.isEmpty == true &&
      reader.olderFailure == nil && !reader.loadingOlder))
    let revoked = await startOlder()
    source.error = .host(code: "grant_revoked")
    await reader.refresh(using: source, open: false, includeHistory: false)
    await source.gate?.release()
    await revoked.value
    checks.append(("project.revocationFencesOlderPage", reader.failure == .revoked && reader.history == nil &&
      reader.session == nil && !reader.loadingOlder))
  }

  // Synchronous on MainActor. Cancel every queued transport task before yielding.
  static func checkProjectConversationDelivery(directory: URL, connection: RemoteConnection,
      connections: RemoteConnectionStore, disk: RemoteHistoryCache, scope: ExecutionTargetScope,
      checks: inout [(String, Bool)]) throws {
    try checkProjectPages(&checks)
    let root = UUID().uuidString.lowercased()
    let child = UUID().uuidString.lowercased()
    let provider = G0Transport.RunProviderRef(id: "rotom", label: "Rotom", available: true, agentProfileId: "rotom:default",
      models: [.init(id: "model-a", providerId: "upstream", label: "A")],
      permissions: [.init(id: "full_access", label: "Full")])
    func session(_ id: String, cwd: String = "/repo") -> SessionIdentity {
      .project(providerId: provider.id, agentProfileId: provider.agentProfileId, cwd: cwd,
        projectChat: .init(rootId: root, conversationId: id), scope: scope)
    }
    let main = session(root)
    let task = session(child)
    let store = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: directory, targetScope: scope)
    store.executionTargetAvailable = true
    store.mockMode = true
    store.providers = .loaded([provider])
    checks.append(("project.invalidAddressKeepsFocus", !store.prepareProjectConversation(session("native-id")) &&
      !store.prepareProjectConversation(session(root, cwd: "")) && store.activeSessionIdentity == nil))
    checks.append(("project.requiresExplicitPermission", store.prepareProjectConversation(main) &&
      store.requiresPermissionChoice && !store.controlsReady && store.runId == nil && store.outbox.isEmpty))
    store.choosePermission("full_access")
    store.chooseModel(provider.models?.first?.selectionId)
    let key = store.modelSelectionKey()
    checks.append(("project.repeatedPreparationKeepsControls", store.prepareProjectConversation(main) &&
      store.chosenModel?.id == "model-a" && store.permissionMode == "full_access" && store.controlsReady))
    checks.append(("project.childControlsAreIndependent", store.prepareProjectConversation(task) &&
      store.modelSelectionKey() != key && store.chosenModel == nil && store.requiresPermissionChoice))
    store.choosePermission("full_access")
    store.mockMode = false
    checks.append(("project.cannotRedirectChildToRoot", !store.submitFollowUp(prompt: "wrong", to: main) &&
      store.activeSessionIdentity == task && store.outbox.isEmpty))
    let image = RemoteRunClient.Attachment(kind: .image, name: "fixture.png", mimeType: "image/png", dataBase64: "AQI=", size: 2)
    let sent = store.submitFollowUp(prompt: "child request", to: task, attachments: [image])
    for job in store.deliveryTasks.values { job.cancel() }
    guard let pending = store.outbox.first else { throw CocoaError(.fileReadUnknown) }
    checks.append(("project.firstSendHasOnlyManagedAddress", sent && pending.attempted == true &&
      pending.reopenedIdentity == task && pending.routing.projectChat == task.projectChat &&
      pending.routing.resume == nil && pending.routing.queueBehindRunId == nil && !pending.isQueued &&
      pending.routing.attachments == [image] && pending.routing.permissionMode == "full_access"))
    checks.append(("project.unconfirmedSendKeepsOriginalFocus", !store.prepareProjectConversation(main) &&
      !store.resumeObservation(runId: "different", project: task) && store.activeSessionIdentity == task &&
      store.pendingSubmission?.intentId == pending.intentId))
    var mismatch = pending.routing
    mismatch.projectChat = main.projectChat
    checks.append(("project.refusesConflictingCheckpoint", !store.saveRecoveryCheckpoint(intentId: pending.intentId,
      routing: mismatch, identity: task, runId: nil)))
    let restored = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: directory, targetScope: scope)
    checks.append(("project.relaunchRetainsExactIntent", restored.activeSessionIdentity == task &&
      restored.pendingSubmission?.intentId == pending.intentId && restored.outbox.first?.routing == pending.routing &&
      restored.hasUncertainSubmission && restored.deliveryTasks.isEmpty))
    let client = RemoteRunClient(connection: connection, executionTarget: scope.targetBinding)
    store.deliveryFinished(pending, result: .accepted("ledger"), client: client)
    store.stopObservation()
    func marker(_ detail: String) throws {
      let data = try JSONSerialization.data(withJSONObject: [
        "kind": "run_progress", "seq": 1, "at": 1, "runId": "ledger", "detail": detail
      ])
      let event = try JSONDecoder().decode(G0Transport.RunLedgerEvent.self, from: data)
      store.apply(event: event, generation: store.generation, identity: task)
    }
    try marker(#"{"event":"session","externalSessionId":"native"}"#)
    try marker(#"{"event":"bound","ledgerRunId":"ledger","scryRunId":"trace"}"#)
    checks.append(("project.nativeMarkerCannotRebind", store.liveExternalSessionId == nil &&
      store.liveHostRunId == "trace" && store.composerIdentity(for: task) == task && store.modelSelectionSession == task))
    let queued = store.submitFollowUp(prompt: "follow-up", to: task)
    for job in store.deliveryTasks.values { job.cancel() }
    let relaunched = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: directory, targetScope: scope)
    relaunched.stopObservation()
    let queue = relaunched.outbox.first
    checks.append(("project.queueSurvivesWithoutNativePredecessor", queued && queue?.isQueued == true &&
      queue?.routing.projectChat == task.projectChat && queue?.routing.queueBehindRunId == nil &&
      queue?.routing.resume == nil && queue?.reopenedIdentity == task && relaunched.runId == "ledger" &&
      relaunched.deliveryTasks.isEmpty && relaunched.activeSessionIdentity == task))
    let localPath = directory.appendingPathComponent("local")
    let local = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: localPath)
    checks.append(("project.differentTargetRejected", !local.prepareProjectConversation(task) && !local.persistOutbox([pending])))
    let localPage = SessionIdentity.project(providerId: provider.id, agentProfileId: provider.agentProfileId, cwd: task.cwd,
      projectChat: .init(rootId: root, conversationId: child))
    let localItem = PendingSubmission(intentId: pending.intentId, routing: pending.routing, identity: localPage, attempted: true)
    guard local.persistOutbox([localItem]), let url = local.outboxURL else { throw CocoaError(.fileWriteUnknown) }
    let file = try JSONDecoder().decode(OutboxFile.self, from: Data(contentsOf: url))
    var changed = connection
    changed.deviceId += "-repaired"
    let other = RemoteConnectionStore(defaults: connections.defaults, key: "project.other.pairing")
    other.save(changed)
    let repaired = RemoteRunStore(connections: other, historyDisk: disk, stateDirectory: localPath)
    checks.append(("project.repairCannotReuseOldDelivery", file.version == 2 && repaired.outbox.isEmpty &&
      repaired.submitError != nil && repaired.deliveryTasks.isEmpty))
  }
}
#endif
