import Foundation
import RemoteTransport

#if DEBUG
extension RemoteRunStore {
  static func selfTestComposerIdentity(directory: URL, connections: RemoteConnectionStore) async throws -> [(String, Bool)] {
    let disk = RemoteHistoryCache(directory: directory.appendingPathComponent("history"))
    let a = G0Transport.RunProviderRef(id: "pi", label: "Pi A", available: true, agentProfileId: "profile-a")
    let b = G0Transport.RunProviderRef(id: "pi", label: "Pi B", available: true, agentProfileId: "profile-b")
    let repo = G0Transport.RunProjectRef(path: "/repo", label: "repo")
    let other = G0Transport.RunProjectRef(path: "/other", label: "other")
    let page = SessionIdentity.new(providerId: a.id, agentProfileId: a.agentProfileId, cwd: repo.path)
    let session = page.bound(to: "assigned-id")
    let independent = SessionIdentity.opened(providerId: b.id, agentProfileId: b.agentProfileId,
                                            cwd: repo.path, externalSessionId: "separate-id")
    let routing = RemoteRunClient.Routing(cwd: repo.path, providerId: a.id, agentProfileId: a.agentProfileId,
                                          prompt: "uncertain follow-up", resume: session.externalSessionId)
    let pending = PendingSubmission(intentId: "unconfirmed", routing: routing, identity: page,
                                    uncertainty: "delivery_attempted", attempted: true)
    let photo = DraftAttachment(kind: .image, name: "photo.jpg", mimeType: "image/jpeg", data: Data([1, 2]))
    func restore(_ name: String) throws -> AppModel {
      let path = directory.appendingPathComponent(name)
      let seed = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: path)
      guard seed.persistOutbox([pending]),
            seed.saveRecoveryCheckpoint(intentId: pending.intentId, routing: routing, identity: page, runId: nil) else {
        throw CocoaError(.fileWriteUnknown)
      }
      let model = AppModel(connections: connections, historyDisk: disk, stateDirectory: path)
      let store = model.targetCoordinator.localStore
      model.route = .chat
      store.projects = .loaded([repo, other])
      store.providers = .loaded([a, b])
      store.mockMode = true
      store.loadActiveContext()
      store.mockMode = false
      guard store.controlsReady, store.chosenProvider?.agentProfileId == a.agentProfileId else {
        throw CocoaError(.fileReadUnknown)
      }
      model.chatDraft(for: page, from: store).wrappedValue = .init(text: "only A", attachments: [photo])
      return model
    }
    var checks: [(String, Bool)] = []
    for accepted in [false, true] {
      let path = accepted ? "recorded" : "rejected"
      let model = try restore(path)
      let store = model.targetCoordinator.localStore
      guard let client = store.makeClient() else { throw CocoaError(.fileReadUnknown) }
      if accepted {
        store.applyReconciledIntentStatus(intentId: pending.intentId, runId: "accepted-run", client: client)
        // No live session marker has arrived. Stop the poll before its first network read.
        store.stopObservation()
      } else {
        store.retryUncertainSend(intentId: pending.intentId)
        store.deliveryFinished(pending, result: .rejected("invalid_target"), client: client)
      }
      let visible = model.chatDraft(for: store.activeSessionIdentity, from: store).wrappedValue
      checks.append(("composer.\(path)KeepsAssignedSession",
        store.pendingSubmission == nil && store.composerIdentity(for: page) == session &&
        visible.text == "only A" && visible.attachments == [photo]))
      if accepted {
        store.liveHostRunId = "host-run-a"
        store.lifecycle = .running
        store.applyProviderControls(b, cwd: repo.path)
        checks.append(("composer.noQueueBehindAnotherProfile",
          !store.submitFollowUp(prompt: "only B", to: independent) && store.outbox.isEmpty &&
          store.activeSessionIdentity == page))
        store.applyProviderControls(a, cwd: repo.path)
        let reopened = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: directory.appendingPathComponent(path))
        reopened.stopObservation()
        checks.append(("composer.recordedRelaunchKeepsResume",
          reopened.runId == "accepted-run" && reopened.composerIdentity(for: page) == session))
        store.apply(runState: "settled", generation: store.generation, identity: page)
        store.terminalDrainCompleted = true
      }
      let sent = model.sendChatDraft(for: page, from: store)
      store.deliveryTasks.values.forEach { $0.cancel() }
      let next = store.outbox.first?.routing
      checks.append(("composer.\(path)NextSendResumesAssignedSession",
        sent && next?.resume == routing.resume && next?.agentProfileId == a.agentProfileId &&
        next?.prompt == "only A" && next?.attachments == [photo.wireValue]))
    }

    for change in ["profile", "project", "late profile"] {
      let model = try restore(change)
      let store = model.targetCoordinator.localStore
      guard let client = store.makeClient() else { throw CocoaError(.fileReadUnknown) }
      store.mockMode = true
      for _ in 0..<3 {
        model.goBack()
        if change == "project" { store.chooseProject(other) } else { store.chooseProvider(b) }
        model.route = .chat
        store.loadActiveContext()
      }
      store.mockMode = false
      store.applyReconciledIntentStatus(intentId: pending.intentId, runId: nil, client: client)
      let restored = model.restoreUncertainSend(intentId: pending.intentId, from: store)
      if change == "late profile" { store.applyProviderControls(b, cwd: repo.path) }
      let sent = model.sendChatDraft(for: page, from: store)
      store.deliveryTasks.values.forEach { $0.cancel() }
      let expected = "only A\n\n" + routing.prompt
      if change == "late profile" {
        let preserved = model.composerDraft(for: .conversation(session)).wrappedValue
        checks.append(("composer.mismatchedControlsKeepDraft",
          !sent && store.outbox.isEmpty && preserved.text == expected && preserved.attachments == [photo] &&
          store.composerBlockReason(for: page) == ConnectionCopy.sessionContextMismatch))
        store.mockMode = true
        store.loadActiveContext(force: true)
        store.mockMode = false
        let retried = model.sendChatDraft(for: page, from: store)
        store.deliveryTasks.values.forEach { $0.cancel() }
        checks.append(("composer.restoreButtonRebindsOriginal",
          retried && store.outbox.first?.routing.agentProfileId == a.agentProfileId &&
          store.outbox.first?.routing.resume == routing.resume && store.outbox.first?.routing.prompt == expected))
      } else {
        let next = store.outbox.first?.routing
        checks.append(("composer.restoreOriginalAfter.\(change)",
          restored == nil && sent && next?.resume == routing.resume && next?.agentProfileId == a.agentProfileId &&
          next?.cwd == repo.path && next?.prompt == expected && next?.attachments == [photo.wireValue]))
      }
    }

    for late in [false, true] {
      let order = late ? "afterReturn" : "beforeReturn"
      let model = try restore(order)
      let store = model.targetCoordinator.localStore
      guard let client = store.makeClient() else { throw CocoaError(.fileReadUnknown) }
      store.projectsLoadedAt = Date()
      store.providersLoadedAt = Date()
      store.providerDiscoverySupported = true
      let controlsGate = CatalogTestGate()
      let commandsGate = CatalogTestGate()
      store.providerControlsFixture = { provider, cwd, profile in
        if late && cwd == other.path { await controlsGate.pause() }
        guard provider == a.id, profile == a.agentProfileId else { throw CocoaError(.fileReadUnknown) }
        return a
      }
      store.commandsFixture = { provider, cwd, profile in
        if late && cwd == other.path { await commandsGate.pause() }
        guard provider == a.id, profile == a.agentProfileId else { throw CocoaError(.fileReadUnknown) }
        return .init(commands: [.init(name: cwd == repo.path ? "a-only" : "b-only", description: cwd)])
      }
      // Exercise both a warm A command catalog and an uncached return.
      if late {
        store.loadCommands(providerId: a.id, cwd: repo.path, agentProfileId: a.agentProfileId)
        await store.commandsTask?.value
      }
      model.goBack()
      store.chooseProject(other)
      guard let controlsB = store.providerControlsTask, let commandsB = store.commandsTask else {
        throw CocoaError(.fileReadUnknown)
      }
      if late {
        await controlsGate.waitForArrival()
        await commandsGate.waitForArrival()
      } else {
        await controlsB.value
        await commandsB.value
        checks.append(("composer.projectBReadyBeforeReturn",
          store.controlsReady && store.chosen?.path == other.path && store.slashCommands.map(\.name) == ["b-only"]))
      }
      model.route = .chat
      store.loadActiveContext()
      // Only wait for A here. The old B reads deliberately ignore cancellation
      // and can still deliver successful replies after A has become ready.
      if store.providerControlsTask != controlsB { await store.providerControlsTask?.value }
      if store.commandsTask != commandsB { await store.commandsTask?.value }
      if late {
        await controlsGate.release()
        await commandsGate.release()
        await controlsB.value
        await commandsB.value
      }
      store.applyReconciledIntentStatus(intentId: pending.intentId, runId: nil, client: client)
      let issue = model.restoreUncertainSend(intentId: pending.intentId, from: store)
      checks.append(("composer.\(order).commandsBelongToA",
        store.slashCommands.map(\.name) == ["a-only"] && !store.slashCommandsLoading))
      let ready = !store.providerControlsLoading && store.composerBlockReason(for: page) == nil
      let sent = model.sendChatDraft(for: page, from: store)
      store.deliveryTasks.values.forEach { $0.cancel() }
      checks.append(("composer.\(order).canSendOnA",
        issue == nil && ready && sent && store.outbox.first?.routing.cwd == repo.path &&
        store.outbox.first?.routing.agentProfileId == a.agentProfileId && store.outbox.first?.routing.resume == routing.resume))
    }
    let file = directory.appendingPathComponent("blocked-state")
    try Data("not a directory".utf8).write(to: file)
    let blocked = RemoteRunStore(connections: connections, historyDisk: disk, stateDirectory: file)
    blocked.activeSessionIdentity = page
    blocked.liveExternalSessionId = session.externalSessionId
    blocked.chosen = repo
    blocked.applyProviderControls(b, cwd: repo.path)
    checks.append(("composer.writeFailureKeepsPriorDestination",
      !blocked.submitFollowUp(prompt: "only B", to: independent) && blocked.outbox.isEmpty &&
      blocked.composerIdentity(for: page) == session))
    checks += try await selfTestProviderRefresh(directory: directory, connections: connections)
    checks += try await selfTestScopedRestore(directory: directory, connections: connections)
    checks += await selfTestCommandOwnership(directory: directory, connections: connections)
    return checks
  }

  private static func selfTestScopedRestore(directory: URL, connections: RemoteConnectionStore) async throws -> [(String, Bool)] {
    let path = directory.appendingPathComponent("v2-restore")
    let metadata = G0Transport.RunProviderRef(id: "rotom", label: "Rotom", available: true, agentProfileId: "rotom:default")
    let page = SessionIdentity.opened(providerId: metadata.id, agentProfileId: metadata.agentProfileId,
                                      cwd: "/repo", externalSessionId: "rotom-v2-restore")
    let effort = G0Transport.RunControlOption(id: "high", label: "High")
    let full = G0Transport.RunControlOption(id: "full_access", label: "Full")
    let model = G0Transport.RunModelOption(id: "same", providerId: "selected", label: "Selected", efforts: [effort])
    let other = G0Transport.RunModelOption(id: model.id, providerId: "other", label: "Other")
    let routing = RemoteRunClient.Routing(cwd: page.cwd, providerId: page.providerId, agentProfileId: page.agentProfileId,
      prompt: "pending", modelId: model.id, modelProviderId: model.providerId, effort: effort.id,
      permissionMode: full.id, resume: page.externalSessionId)
    let pending = PendingSubmission(intentId: "rotom-v2", routing: routing, identity: page,
                                     uncertainty: "delivery_attempted", attempted: true)
    let seed = RemoteRunStore(connections: connections, stateDirectory: path)
    guard seed.persistOutbox([pending]),
          seed.saveRecoveryCheckpoint(intentId: pending.intentId, routing: routing, identity: page, runId: nil) else {
      throw CocoaError(.fileWriteUnknown)
    }
    let store = RemoteRunStore(connections: connections, stateDirectory: path)
    store.projects = .loaded([.init(path: page.cwd, label: "repo")])
    store.projectsLoadedAt = Date()
    store.providersFixture = { ([metadata], 2) }
    store.commandsFixture = { _, _, _ in .init(commands: []) }
    func controls(_ models: [G0Transport.RunModelOption], _ permissions: [G0Transport.RunControlOption]) -> G0Transport.RunProviderRef {
      .init(id: metadata.id, label: metadata.label, available: true, agentProfileId: metadata.agentProfileId,
            models: models, permissions: permissions)
    }
    let scoped = controls([other, model], [full])
    func load(_ reply: G0Transport.RunProviderRef, initial: Bool = false) async {
      store.providerControlsFixture = { provider, cwd, profile in
        guard provider == page.providerId, cwd == page.cwd, profile == page.agentProfileId else { throw CocoaError(.fileReadUnknown) }
        return reply
      }
      if initial { store.loadActiveContext() }
      else { store.loadProviders(preferredId: page.providerId, preferredAgentProfileId: page.agentProfileId, force: true) }
      await store.providersTask?.value
      await store.providerControlsTask?.value
      await store.commandsTask?.value
    }
    func matchesRoute() -> Bool {
      store.providers == .loaded([metadata]) && store.chosenModel == model && store.chosenEffort == effort.id &&
        store.permissionMode == full.id && store.composerBlockReason(for: page) == nil
    }
    await load(scoped, initial: true)
    var checks = [("providers.rotom.v2RestoresScopedRoute", matchesRoute() && store.outbox == [pending])]
    await load(scoped)
    checks.append(("providers.rotom.v2RefreshRetainsRoute", matchesRoute()))
    await load(controls([other], [full]))
    checks.append(("providers.rotom.v2WrongModelSourceBlocks", !store.controlsReady && store.modelSelectionIssue != nil))
    let noEffort = G0Transport.RunModelOption(id: model.id, providerId: model.providerId, label: model.label, efforts: [])
    await load(controls([other, noEffort], [full]))
    checks.append(("providers.rotom.v2MissingEffortBlocks", !store.controlsReady && store.modelSelectionIssue != nil))
    await load(controls([other, model], [.init(id: "default", label: "Default")]))
    checks.append(("providers.rotom.v2MissingPermissionBlocks", !store.controlsReady && store.permissionSelectionIssue != nil))
    await load(scoped)
    checks.append(("providers.rotom.v2ControlsReturnWithoutChangingIntent", matchesRoute() && store.outbox == [pending]))
    return checks
  }

  private static func selfTestCommandOwnership(directory: URL, connections: RemoteConnectionStore) async -> [(String, Bool)] {
    let preview = RemoteRunStore(connections: connections, stateDirectory: directory.appendingPathComponent("preview"))
    preview.mockMode = true
    let root = "/Users/demo/Projects/scry"
    let codex = G0Transport.RunProviderRef(id: "codex", label: "Codex", available: true)
    let a = G0Transport.RunProviderRef(id: "pi", label: "Pi A", available: true, agentProfileId: "profile-a")
    let b = G0Transport.RunProviderRef(id: "pi", label: "Pi B", available: true, agentProfileId: "profile-b")
    preview.providers = .loaded([codex, a, b])
    preview.chosen = .init(path: root + "/apps/ios", label: "ios")
    preview.chooseProvider(codex)
    preview.commands = .loaded([.init(name: "old-directory", description: "previous")])
    preview.activeSessionIdentity = .opened(providerId: codex.id, cwd: root, externalSessionId: "codex-pinned-1")
    preview.loadActiveContext()
    var checks = [("commands.previewRebindsToChatWorkspace",
      preview.chosen?.path == root && preview.slashCommands.contains { $0.name == "review" } &&
      !preview.slashCommands.contains { $0.name == "old-directory" } && preview.makeClient() == nil)]
    preview.loadCommands(providerId: codex.id, cwd: root, force: true)
    checks.append(("commands.previewRefreshKeepsCatalog",
      preview.slashCommands.first?.name == "review" && preview.commandsTask == nil))
    preview.chooseProvider(b)
    checks.append(("commands.previewCannotLeakIntoDifferentProfile",
      preview.slashCommands.isEmpty && preview.commandsTask == nil))
    preview.chooseProvider(codex)
    preview.chooseProject(.init(path: "/Users/demo/Projects/rate-native", label: "rate-native"))
    checks.append(("commands.previewCannotLeakIntoOtherWorkspace",
      preview.slashCommands.isEmpty && preview.makeClient() == nil))
    preview.chooseProject(.init(path: root, label: "scry"))
    checks.append(("commands.previewReturnsToOwnedWorkspace",
      preview.slashCommands.first?.name == "review" && preview.commandsTask == nil))

    let store = RemoteRunStore(connections: connections, stateDirectory: directory.appendingPathComponent("command-profile"))
    store.chosen = .init(path: root, label: "scry")
    store.providers = .loaded([a, b])
    store.providerControlsFixture = { _, _, profile in profile == a.agentProfileId ? a : b }
    store.commandsFixture = { _, _, profile in
      .init(commands: [.init(name: profile == a.agentProfileId ? "a-only" : "b-only", description: "fixture")])
    }
    store.chooseProvider(a)
    await store.commandsTask?.value
    await store.providerControlsTask?.value
    let loadedA = store.slashCommands.map(\.name) == ["a-only"]
    store.applyProviderCatalog([b])
    checks.append(("commands.removedProfileDoesNotLeaveCommands",
      loadedA && store.chosenProvider == nil && store.slashCommands.isEmpty))
    store.chooseProvider(b)
    await store.commandsTask?.value
    await store.providerControlsTask?.value
    checks.append(("commands.replacementProfileOwnsCatalog", store.slashCommands.map(\.name) == ["b-only"]))
    store.applyProviderCatalog([a, b])
    store.chooseProvider(a)
    await store.providerControlsTask?.value
    await store.commandsTask?.value
    checks.append(("commands.returnToProfileKeepsCacheSeparate", store.slashCommands.map(\.name) == ["a-only"]))
    return checks
  }

  private static func selfTestProviderRefresh(directory: URL, connections: RemoteConnectionStore) async throws -> [(String, Bool)] {
    var checks: [(String, Bool)] = []
    let fresh = G0Transport.RunProviderRef(id: "pi", label: "New", available: true)
    let stale = G0Transport.RunProviderRef(id: "codex", label: "Old", available: true)
    for early in [false, true] {
      let order = early ? "oldFailsFirst" : "oldSucceedsLast"
      let store = RemoteRunStore(connections: connections,
        historyDisk: RemoteHistoryCache(directory: directory.appendingPathComponent("cache-" + order)),
        stateDirectory: directory.appendingPathComponent(order))
      let gate = CatalogTestGate()
      let replacement = CatalogTestGate()
      var calls = 0
      store.providersFixture = {
        calls += 1
        if calls == 1 {
          await gate.pause()
          if early { throw URLError(.timedOut) }
          return ([stale], 1)
        }
        if early { await replacement.pause() }
        return ([fresh], 2)
      }
      store.loadProviders()
      guard let first = store.providersTask else { throw CocoaError(.fileReadUnknown) }
      await gate.waitForArrival()
      store.loadProviders()
      checks.append(("providers.\(order).preloadJoins", store.providersTask == first && calls == 1))
      // The picker and MCP panel both use a forced refresh after their timeout.
      store.loadProviders(force: true)
      let retry = store.providersTask
      if let retry, retry != first {
        if early { await replacement.waitForArrival() } else { await retry.value }
      }
      checks.append(("providers.\(order).refreshStartsBeforeOldReply",
        calls == 2 && (early || store.providers == .loaded([fresh]))))
      await gate.release()
      await first.value
      if early {
        checks.append(("providers.oldErrorCannotEndReplacement",
          store.providers == .loading && store.providersTask == retry && retry != nil))
        await replacement.release()
        await retry?.value
      }
      checks.append(("providers.\(order).onlyLatestPublishes",
        calls == 2 && store.providers == .loaded([fresh]) && store.providerDiscoverySupported == true &&
        store.providersTask == nil && store.connectionObservation == .reachable))
    }
    for id in ["rotom", "pi", "codex"] {
      let store = RemoteRunStore(connections: connections, stateDirectory: directory.appendingPathComponent("permissions-" + id))
      let profile = id == "codex" ? nil : "\(id):default"
      let metadata = G0Transport.RunProviderRef(id: id, label: id, available: true, agentProfileId: profile)
      let normal = G0Transport.RunControlOption(id: "default", label: "默认审批")
      let full = G0Transport.RunControlOption(id: "full_access", label: "本机完全访问")
      let catalog = G0Transport.RunProviderRef(id: id, label: id, available: true, agentProfileId: profile,
        permissions: id == "codex" ? [normal, full] : [full])
      let changed = G0Transport.RunProviderRef(id: id, label: id, available: true,
        agentProfileId: profile, permissions: [normal])
      store.chosen = .init(path: "/repo", label: "repo")
      store.commandsFixture = { _, _, _ in .init(commands: []) }
      store.providersFixture = { ([metadata], 2) }
      store.providerControlsFixture = { _, _, _ in catalog }
      store.chooseProvider(catalog)
      await store.providerControlsTask?.value
      await store.commandsTask?.value
      if id != "codex" {
        checks.append(("providers.\(id).noImplicitPermissionReset",
          store.requiresPermissionChoice && !store.useProviderDefaultsForRestoredControls()))
        store.providerControlsFixture = { _, _, _ in throw URLError(.timedOut) }
        store.retryProviderControls()
        await store.providerControlsTask?.value
        checks.append(("providers.\(id).failedRefreshOffersRetry",
          store.providerControlsError != nil && !store.providerControlsLoaded &&
          !store.restoredControlsBlockSend && !store.controlsReady))
        var retries = 0
        store.providerControlsFixture = { provider, cwd, requestedProfile in
          guard provider == id, cwd == "/repo", requestedProfile == profile else { throw URLError(.badURL) }
          retries += 1
          return catalog
        }
        if !store.useProviderDefaultsForRestoredControls() { store.retryProviderControls() }
        await store.providerControlsTask?.value
        checks.append(("providers.\(id).retryReturnsToExplicitPermission",
          retries == 1 && store.providerControlsError == nil && store.requiresPermissionChoice &&
          store.permissionMode == normal.id && !store.controlsReady && store.outbox.isEmpty))
      }
      store.choosePermission(full.id)
      let hold = CatalogTestGate()
      store.providerControlsFixture = { _, _, _ in await hold.pause(); return catalog }
      store.loadProviders(force: true)
      await store.providersTask?.value
      if store.providerControlsTask != nil { await hold.waitForArrival() }
      checks.append(("providers.\(id).metadataRetainsVisibleChoice",
        store.chosenProvider == catalog && store.permissionMode == full.id && !store.controlsReady && store.providerControlsLoading))
      await hold.release()
      await store.providerControlsTask?.value
      checks.append(("providers.\(id).controlsPreserveValidPermission", store.permissionMode == full.id && store.controlsReady))
      store.providerControlsFixture = { _, _, _ in changed }
      store.loadProviders(force: true)
      await store.providersTask?.value
      await store.providerControlsTask?.value
      checks.append(("providers.\(id).refreshBlocksRemovedPermission", store.permissionMode == full.id &&
        store.permissionSelectionIssue != nil && !store.controlsReady))
      store.providerControlsFixture = { _, _, _ in throw URLError(.notConnectedToInternet) }
      store.retryProviderControls()
      await store.providerControlsTask?.value
      checks.append(("providers.\(id).staleSnapshotCannotResetChoice",
        store.providerControlsError != nil && !store.restoredControlsBlockSend &&
        !store.useProviderDefaultsForRestoredControls() && store.permissionMode == full.id))
      store.providerControlsFixture = { _, _, _ in changed }
      store.retryProviderControls()
      await store.providerControlsTask?.value
      checks.append(("providers.\(id).freshSnapshotCanOfferReset",
        store.restoredControlsBlockSend && store.permissionMode == full.id && !store.controlsReady))
      store.providersFixture = { ([changed], 1) }
      store.loadProviders(force: true)
      await store.providersTask?.value
      checks.append(("providers.\(id).legacyRefreshCannotRewriteChoice", !store.controlsReady && store.permissionMode == full.id))
      store.choosePermission(normal.id)
      checks.append(("providers.\(id).explicitChangeUnblocks", store.controlsReady && store.permissionMode == normal.id))
    }
    let denied = directory.appendingPathComponent("read-only")
    try FileManager.default.createDirectory(at: denied, withIntermediateDirectories: true)
    try FileManager.default.setAttributes([.posixPermissions: 0o500], ofItemAtPath: denied.path)
    defer { try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: denied.path) }
    do {
      try Data("history".utf8).write(to: denied.appendingPathComponent("cache"), options: .atomic)
      checks.append(("history.deniedWriteDoesNotClaimLocked", false))
    } catch {
      let notice = historyCacheWriteNotice("save failed", error: error)
      checks.append(("history.deniedWriteDoesNotClaimLocked",
        !notice.contains("设备锁屏") && notice.contains("缓存") && notice.contains("重新打开会话")))
    }
    let full = historyCacheWriteNotice("out of space", error: CocoaError(.fileWriteOutOfSpace))
    checks.append(("history.otherWriteErrorsKeepCause", full.contains("out of space") && !full.contains("解锁")))
    let denial = NSError(domain: NSPOSIXErrorDomain, code: Int(POSIXErrorCode.EACCES.rawValue))
    let wrapped = NSError(domain: NSCocoaErrorDomain, code: NSFileWriteUnknownError,
                          userInfo: [NSUnderlyingErrorKey: denial])
    checks.append(("history.wrappedDenialDoesNotInferLock",
      historyCacheWriteNotice("save failed", error: wrapped) == ConnectionCopy.historyCacheWriteDenied))
    return checks
  }
}
#endif
