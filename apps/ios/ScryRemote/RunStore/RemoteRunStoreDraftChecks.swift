import Foundation
import RemoteTransport

#if DEBUG
extension RemoteRunStore {
  static func selfTestDraftRecovery(directory: URL, connections: RemoteConnectionStore,
                                    identity: SessionIdentity) async throws -> [(String, Bool)] {
    let disk = RemoteHistoryCache(directory: directory.appendingPathComponent("cache"))
    let model = AppModel(connections: connections, historyDisk: disk, stateDirectory: directory)
    let store = model.targetCoordinator.localStore
    let routing = RemoteRunClient.Routing(cwd: identity.cwd, providerId: identity.providerId, agentProfileId: nil,
                                          prompt: "definitive rejection")
    let rejected = PendingSubmission(intentId: "denied", routing: routing, identity: identity, attempted: true)
    guard let client = store.makeClient(), let sessionId = identity.externalSessionId else { throw CocoaError(.fileReadUnknown) }
    store.outbox = [rejected]
    store.deliveryFinished(rejected, result: .rejected("invalid_target"), client: client)
    let reopened = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: directory)
    var checks = [("rejected.restartKeepsDefinitiveRejection",
      reopened.backgroundSends.first?.failure == "invalid_target" &&
      reopened.backgroundSends.first?.uncertainty == nil && reopened.deliveryTasks.isEmpty)]
    reopened.retryUncertainSend(intentId: rejected.intentId)
    checks.append(("rejected.cannotRetryAsUnknown",
      reopened.outbox.first?.failure == "invalid_target" && reopened.deliveryTasks.isEmpty))
    reopened.deliveryTasks.values.forEach { $0.cancel() }
    var legacy = rejected
    legacy.failure = "invalid_target"
    legacy.uncertainty = "delivery_attempted"
    guard store.persistOutbox([legacy]),
          store.saveRecoveryCheckpoint(intentId: legacy.intentId, routing: routing, identity: identity, runId: nil) else {
      throw CocoaError(.fileWriteUnknown)
    }
    let normalized = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: directory)
    checks.append(("rejected.staleCheckpointCannotRevive",
      !normalized.hasUnresolvedRun && normalized.backgroundSends.first?.failure == legacy.failure &&
      normalized.backgroundSends.first?.uncertainty == nil))
    let provisional = SessionIdentity.new(providerId: identity.providerId, cwd: identity.cwd)
    var followUp = routing
    followUp.resume = sessionId
    let queued = PendingSubmission(intentId: "follow-up", routing: followUp, identity: provisional,
                                   uncertainty: "delivery_attempted", attempted: true)
    store.outbox = [queued]
    let different = SessionIdentity.opened(providerId: identity.providerId, agentProfileId: "other",
                                            cwd: identity.cwd, externalSessionId: sessionId)
    checks.append(("draft.recognizesReopenedFollowUp",
      store.backgroundSend(for: provisional) == queued && store.backgroundSend(for: identity) == queued &&
      store.backgroundSend(for: different) == nil))
    guard store.persistOutbox([queued]),
          store.saveRecoveryCheckpoint(intentId: queued.intentId, routing: followUp, identity: provisional, runId: nil) else {
      throw CocoaError(.fileWriteUnknown)
    }
    let relaunched = AppModel(connections: connections, historyDisk: store.historyDisk, stateDirectory: directory)
    let resumed = relaunched.targetCoordinator.localStore
    relaunched.composerDraft(for: .conversation(provisional)).wrappedValue.text = "typed after restart"
    resumed.intentStatusFixture = { _ in nil }
    resumed.reconcileUncertain()
    await resumed.deliveryTasks[queued.intentId]?.value
    let issue = relaunched.restoreUncertainSend(intentId: queued.intentId, from: resumed)
    let expected = "typed after restart\n\n" + followUp.prompt
    checks.append(("draft.recoveredFollowUpKeepsResume",
      issue == nil && resumed.liveExternalSessionId == identity.externalSessionId && !resumed.hasUnresolvedRun &&
      relaunched.composerDraft(for: .conversation(provisional)).wrappedValue.text == expected &&
      relaunched.composerDraft(for: .conversation(identity)).wrappedValue.text == expected &&
      relaunched.composerDraft(for: .newTask(relaunched.targetCoordinator.localScope)).wrappedValue.text.isEmpty))
    let provider = G0Transport.RunProviderRef(id: identity.providerId, label: "Pi", available: true)
    resumed.projects = .loaded([.init(path: identity.cwd, label: "repo")])
    resumed.providers = .loaded([provider])
    resumed.commands = .loaded([])
    resumed.applyProviderControls(provider, cwd: identity.cwd)
    checks.append(("draft.metadataAfterDiscardRestoresControls",
      resumed.chosen?.path == identity.cwd && resumed.controlsReady && !resumed.contextNeedsRestore))
    var rotated = followUp
    rotated.resume = "new-session-id"
    let latest = SessionIdentity.opened(providerId: identity.providerId, cwd: identity.cwd, externalSessionId: "new-session-id")
    let updated = PendingSubmission(intentId: "rotated", routing: rotated, identity: identity,
                                    uncertainty: "delivery_attempted", attempted: true)
    store.outbox = [updated]
    guard store.persistOutbox([updated]) else { throw CocoaError(.fileWriteUnknown) }
    store.intentStatusFixture = { _ in nil }
    store.reconcileUncertain(intentId: updated.intentId)
    await store.deliveryTasks[updated.intentId]?.value
    model.composerDraft(for: .conversation(identity)).wrappedValue.text = "only A"
    model.composerDraft(for: .conversation(latest)).wrappedValue.text = "typed in latest"
    let rotatedIssue = model.restoreUncertainSend(intentId: updated.intentId, from: store)
    checks.append(("draft.restoresToRotatedSession",
      rotatedIssue == nil && model.composerDraft(for: .conversation(latest)).wrappedValue.text == "typed in latest\n\n" + rotated.prompt))
    store.historyTestOffline = true
    store.prepareForSession(providerId: identity.providerId, cwd: identity.cwd, externalSessionId: sessionId)
    store.chosen = .init(path: identity.cwd, label: "repo")
    store.applyProviderControls(provider, cwd: identity.cwd)
    let originalPage = model.composerDraft(for: .conversation(identity))
    let accepted = model.sendChatDraft(for: identity, from: store)
    store.deliveryTasks.values.forEach { $0.cancel() }
    checks.append(("draft.reopenedPageSendsOnlyItsOwnDraft",
      accepted && originalPage.wrappedValue.text.isEmpty &&
      store.outbox.first?.routing.resume == sessionId && store.outbox.first?.routing.prompt == "only A" &&
      model.composerDraft(for: .conversation(latest)).wrappedValue.text == "typed in latest\n\n" + rotated.prompt))
    store.liveExternalSessionId = "new-session-id"
    model.bindDraft(externalSessionId: "new-session-id", to: identity)
    checks.append(("draft.liveRotationDoesNotJoinTwoHistoryPages",
      store.composerIdentity(for: identity) == latest &&
      model.composerDraft(for: .conversation(identity)).wrappedValue.text.isEmpty &&
      model.composerDraft(for: .conversation(latest)).wrappedValue.text == "typed in latest\n\n" + rotated.prompt))
    _ = store.detachFocusedRun()
    checks.append(("draft.leavingRotationRestoresPageDestination",
      store.composerIdentity(for: identity) == identity && store.composerIdentity(for: latest) == latest))

    func attachment(_ name: String, _ count: Int) -> DraftAttachment {
      DraftAttachment(kind: .text, name: name, mimeType: "text/plain", data: Data(repeating: 97, count: count))
    }
    func restore(_ name: String, existing: [DraftAttachment], incoming: [RemoteRunClient.Attachment],
                 shouldRestore: Bool) async throws {
      let draft = model.composerDraft(for: .conversation(identity))
      let original = AppModel.ComposerDraft(text: "new text", attachments: existing)
      draft.wrappedValue = original
      let routing = RemoteRunClient.Routing(cwd: identity.cwd, providerId: identity.providerId, agentProfileId: nil,
                                            prompt: "original", attachments: incoming)
      let pending = PendingSubmission(intentId: name, routing: routing, identity: identity,
                                      uncertainty: "delivery_attempted", attempted: true)
      store.outbox = [pending]
      guard store.persistOutbox([pending]) else { throw CocoaError(.fileWriteUnknown) }
      store.intentStatusFixture = { _ in nil }
      store.reconcileUncertain(intentId: name)
      await store.deliveryTasks[name]?.value
      let issue = model.restoreUncertainSend(intentId: name, from: store)
      let result = draft.wrappedValue
      let reopened = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: directory)
      let ok = shouldRestore
        ? issue == nil && result.text == "new text\n\noriginal" && result.attachments.map(\.wireValue) == existing.map(\.wireValue) + incoming &&
          store.outbox.isEmpty && reopened.outbox.isEmpty
        : issue != nil && result.text == original.text && result.attachments == original.attachments &&
          store.canDiscardUncertainSend(intentId: name) && reopened.outbox == [pending]
      checks.append(("draft.\(name)", ok))
    }
    let small = attachment("note.txt", 3)
    try await restore("mergesWithoutOverwriting", existing: [small], incoming: [attachment("second.txt", 4).wireValue], shouldRestore: true)
    try await restore("overflowCountKeepsBoth", existing: (0..<4).map { attachment("\($0).txt", 1) },
                      incoming: [small.wireValue], shouldRestore: false)
    try await restore("overflowSizeKeepsBoth", existing: [attachment("large.txt", 400 * 1024)],
                      incoming: [attachment("other.txt", 400 * 1024).wireValue], shouldRestore: false)
    let unreadable = RemoteRunClient.Attachment(kind: .text, name: "broken.txt", mimeType: "text/plain", dataBase64: "@", size: 1)
    try await restore("decodeFailureKeepsBoth", existing: [small], incoming: [unreadable], shouldRestore: false)
    let scope = ExecutionTargetScope(gatewayHostId: client.connection.hostId, targetId: "remote",
                                    binding: String(repeating: "a", count: 64), hostId: "target", label: "target",
                                    gatewayIdentity: RemoteHistoryCache.catalogKey(connection: client.connection))
    let target = model.targetCoordinator.store(for: scope)
    let initial = SessionIdentity.new(providerId: identity.providerId, cwd: identity.cwd, scope: scope)
    let first = PendingSubmission(intentId: "initial", routing: routing, identity: initial,
                                  uncertainty: "delivery_attempted", attempted: true)
    target.outbox = [first]
    target.activeSessionIdentity = initial
    target.pendingSubmission = first
    guard target.persistOutbox([first]) else { throw CocoaError(.fileWriteUnknown) }
    target.intentStatusFixture = { _ in nil }
    target.reconcileUncertain()
    await target.deliveryTasks[first.intentId]?.value
    let targetDraft = model.composerDraft(for: .newTask(scope))
    targetDraft.wrappedValue = .init(text: "existing", attachments: [small])
    let waitingDraft = model.composerDraft(for: .conversation(initial))
    waitingDraft.wrappedValue = .init(text: "pending", attachments: [small])
    let importGate = CatalogTestGate()
    let latePhoto = DraftAttachment(kind: .image, name: "photo.jpg", mimeType: "image/jpeg", data: Data([1, 2]))
    let importTask = Task { @MainActor in
      let photos = waitingDraft.attachments
      await importGate.pause()
      if latePhoto.additionIssue(to: photos.wrappedValue) == nil { photos.wrappedValue.append(latePhoto) }
    }
    await importGate.waitForArrival()
    let firstIssue = model.restoreUncertainSend(intentId: first.intentId, from: target)
    checks.append(("draft.firstSendSurvivesLeavingChatOnOriginalHost",
      firstIssue == nil && target.activeSessionIdentity == nil && targetDraft.wrappedValue.attachments == [small] &&
      targetDraft.wrappedValue.text == "existing\n\npending\n\n" + routing.prompt &&
      model.composerDraft(for: .newTask(model.targetCoordinator.localScope)).wrappedValue.text.isEmpty))
    await importGate.release()
    await importTask.value
    checks.append(("draft.photoCompletesAfterRecovery",
      targetDraft.wrappedValue.attachments == [small, latePhoto] &&
      targetDraft.wrappedValue.text == "existing\n\npending\n\n" + routing.prompt))
    targetDraft.wrappedValue = .init()
    let unbound = SessionIdentity.new(providerId: identity.providerId, cwd: identity.cwd, scope: scope)
    var full = routing
    full.attachments = (0..<4).map { attachment("\($0).txt", 1).wireValue }
    let detached = PendingSubmission(intentId: "detached", routing: full, identity: unbound,
                                     uncertainty: "delivery_attempted", attempted: true)
    target.outbox = [detached]
    target.activeSessionIdentity = unbound
    target.pendingSubmission = detached
    guard target.persistOutbox([detached]) else { throw CocoaError(.fileWriteUnknown) }
    model.composerDraft(for: .conversation(unbound)).wrappedValue = .init(text: "keep text", attachments: [small])
    guard model.targetCoordinator.beginNewTask(scope: scope) else { throw CocoaError(.fileReadUnknown) }
    target.reconcileUncertain(intentId: detached.intentId)
    await target.deliveryTasks[detached.intentId]?.value
    let blocked = model.restoreUncertainSend(intentId: detached.intentId, from: target)
    let afterBlock = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: directory, targetScope: scope)
    checks.append(("draft.detachConflictKeepsOriginal",
      blocked != nil && afterBlock.outbox == [detached] && target.backgroundSends == [detached] &&
      targetDraft.wrappedValue.attachments.isEmpty && targetDraft.wrappedValue.text.isEmpty))
    let lateBinding = model.composerDraft(for: .conversation(unbound)).attachments
    let editable = model.waitingDraft(intentId: detached.intentId, from: target)
    checks.append(("draft.conflictEditorOnlyShowsWaitingAttachments",
      editable?.wrappedValue.attachments == [small] && editable?.wrappedValue.text == "keep text"))
    editable?.wrappedValue.attachments.removeAll { $0.id == small.id }
    let retry = model.restoreUncertainSend(intentId: detached.intentId, from: target)
    checks.append(("draft.detachedConflictCanBeEditedAndRecovered",
      retry == nil && targetDraft.wrappedValue.attachments.map(\.wireValue) == full.attachments &&
      targetDraft.wrappedValue.text == "keep text\n\n" + full.prompt && target.outbox.isEmpty))
    checks.append(("draft.latePhotoRechecksRestoredBudget",
      latePhoto.additionIssue(to: lateBinding.wrappedValue) == ConnectionCopy.attachmentCountLimit &&
      model.waitingDraft(intentId: detached.intentId, from: target) == nil))
    checks += try await selfTestReplacementAfterRecovery(directory: directory.appendingPathComponent("selection"),
                                                         connections: connections)
    checks += try await selfTestComposerIdentity(directory: directory.appendingPathComponent("identity"), connections: connections)
    checks += try await selfTestLiveDrafts(directory: directory.appendingPathComponent("live-drafts"), connections: connections)
    return checks
  }

  private static func selfTestReplacementAfterRecovery(directory: URL, connections: RemoteConnectionStore) async throws -> [(String, Bool)] {
    let disk = RemoteHistoryCache(directory: directory.appendingPathComponent("history"))
    let seed = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: directory)
    let identity = SessionIdentity.new(providerId: "pi", cwd: "/repo")
    let routing = RemoteRunClient.Routing(cwd: "/repo", providerId: "pi", agentProfileId: nil, prompt: "keep")
    let pending = PendingSubmission(intentId: "offline", routing: routing, identity: identity,
                                    uncertainty: "delivery_attempted", attempted: true)
    guard seed.persistOutbox([pending]),
          seed.saveRecoveryCheckpoint(intentId: pending.intentId, routing: routing, identity: identity, runId: nil) else {
      throw CocoaError(.fileWriteUnknown)
    }
    let model = AppModel(connections: connections, historyDisk: disk, stateDirectory: directory)
    let store = model.targetCoordinator.localStore
    let replacement = G0Transport.RunProviderRef(id: "codex", label: "Codex", available: true)
    model.route = .chat
    store.latestProviderPreference = ("pi", nil)
    store.projects = .loaded([.init(path: "/repo", label: "repo")])
    store.applyProviderCatalog([replacement])
    store.intentStatusFixture = { _ in nil }
    store.reconcileUncertain()
    await store.deliveryTasks[pending.intentId]?.value
    let issue = model.restoreUncertainSend(intentId: pending.intentId, from: store)
    model.goBack()
    store.mockMode = true
    store.chooseProvider(replacement)
    let ready = store.controlsReady
    store.applyProviderCatalog([replacement])
    var checks = [("draft.explicitProviderSurvivesLateCatalog",
      issue == nil && ready && store.chosenProvider?.id == replacement.id && store.controlsReady &&
      model.composerDraft(for: .newTask(model.targetCoordinator.localScope)).wrappedValue.text == routing.prompt)]
    let original = G0Transport.RunProviderRef(id: "pi", label: "Pi", available: true)
    store.activeRouting = routing
    store.contextNeedsRestore = true
    store.latestProviderPreference = ("pi", nil)
    store.chooseProject(.init(path: "/other", label: "other"))
    store.applyProviderCatalog([original, replacement])
    checks.append(("draft.explicitProjectSurvivesLateCatalog",
      store.chosen?.path == "/other" && store.chosenProvider?.id == replacement.id && store.controlsReady))
    store.activeRouting = routing
    store.contextNeedsRestore = true
    store.latestProviderPreference = ("pi", nil)
    store.applyProviderCatalog([original, replacement])
    checks.append(("draft.automaticSelectionPreservesRecovery",
      store.chosen?.path == routing.cwd && store.chosenProvider?.id == routing.providerId && store.controlsReady))
    return checks
  }
}
#endif
