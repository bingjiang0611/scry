import Foundation
import RemoteTransport

#if DEBUG
extension RemoteRunStore {
  static func selfTestLiveDrafts(directory: URL, connections: RemoteConnectionStore) async throws -> [(String, Bool)] {
    var checks: [(String, Bool)] = []
    let disk = RemoteHistoryCache(directory: directory.appendingPathComponent("history"))
    let provider = G0Transport.RunProviderRef(id: "pi", label: "Pi A", available: true, agentProfileId: "profile-a")
    let previous = SessionIdentity.opened(providerId: provider.id, agentProfileId: provider.agentProfileId,
                                           cwd: "/repo", externalSessionId: "previous")
    let next = previous.bound(to: "next")
    let temporary = SessionIdentity.new(providerId: provider.id, agentProfileId: provider.agentProfileId, cwd: previous.cwd)
    func attachment(_ index: Int) -> DraftAttachment {
      .init(kind: .text, name: "\(index).txt", mimeType: "text/plain", data: Data("file-\(index)".utf8))
    }
    let files = (1...4).map(attachment)
    let extra = attachment(5)
    func fixture(_ name: String, page: SessionIdentity) -> (AppModel, RemoteRunStore) {
      let model = AppModel(connections: connections, historyDisk: disk, stateDirectory: directory.appendingPathComponent(name))
      let store = model.targetCoordinator.localStore
      store.activeSessionIdentity = page
      store.chosen = .init(path: previous.cwd, label: "repo")
      store.applyProviderControls(provider, cwd: previous.cwd)
      return (model, store)
    }
    func report(_ id: String, to store: RemoteRunStore, page: SessionIdentity, stale: Bool = false) throws {
      let marker = try JSONSerialization.data(withJSONObject: ["event": "session", "externalSessionId": id])
      let bytes = try JSONSerialization.data(withJSONObject: [
        "seq": 1, "at": 1, "kind": "run_progress", "runId": "test", "detail": String(decoding: marker, as: UTF8.self)
      ])
      let event = try JSONDecoder().decode(G0Transport.RunLedgerEvent.self, from: bytes)
      store.apply(event: event, generation: store.generation - (stale ? 1 : 0), identity: page)
    }

    for action in ["reopen", "merge", "separate"] {
      let (model, run) = fixture("photo-" + action, page: previous)
      let input = model.chatDraft(for: previous, from: run)
      input.wrappedValue.text = "with photo"
      let gate = CatalogTestGate()
      let photo = DraftAttachment(kind: .image, name: "photo-1.jpg", mimeType: "image/jpeg", data: Data([1, 2]))
      guard let read = DraftPhotoRead.start(into: input, count: 1,
        read: { _ in await gate.pause(); return photo.data },
        encode: { data, budget in data.count <= budget ? data : nil }) else { throw CocoaError(.fileReadUnknown) }
      await gate.waitForArrival()
      if action == "reopen" {
        model.route = .transcript
        model.goBack()
        model.open(.init(providerId: provider.id, agentProfileId: provider.agentProfileId, cwd: previous.cwd,
                         externalSessionId: "previous", label: "prior"), run: run)
      } else {
        model.composerDraft(for: .conversation(next)).wrappedValue.text = "separate"
        try report("next", to: run, page: previous)
        model.switchDraft(for: previous, from: run)
        if action == "merge" { model.combineDrafts(for: previous, from: run) }
      }
      let early = model.sendChatDraft(for: previous, from: run)
      run.deliveryTasks.values.forEach { $0.cancel() }
      if action == "separate" {
        checks.append(("draft.photoIndependentDraftCanSend",
          early && run.outbox.first?.routing.prompt == "separate" && run.outbox.first?.routing.attachments.isEmpty == true))
      } else {
        checks.append(("draft.photo.\(action).blocksWhileLoading",
          !early && run.outbox.isEmpty && model.chatDraft(for: previous, from: run).wrappedValue.isReadingPhotos))
      }
      await gate.release()
      await read.value
      if action != "separate" {
        let submitted = model.sendChatDraft(for: previous, from: run)
        run.deliveryTasks.values.forEach { $0.cancel() }
        checks.append(("draft.photo.\(action).oneSendHasPhoto",
          submitted && run.outbox.count == 1 && run.outbox.first?.routing.attachments == [photo.wireValue]))
      } else {
        let resumed = model.chatDraft(for: previous, from: run).wrappedValue
        checks.append(("draft.photoReturnsToWaitingInput", !resumed.isReadingPhotos && resumed.text == "with photo" &&
          resumed.attachments.map(\.wireValue) == [photo.wireValue]))
      }
    }

    for action in ["cancel", "timeout"] {
      let (model, run) = fixture("pending-" + action, page: previous)
      let input = model.chatDraft(for: previous, from: run)
      input.wrappedValue = .init(text: "keep draft", attachments: [extra])
      let gate = CatalogTestGate()
      guard let first = DraftPhotoRead.start(into: input, count: 1,
        timeout: action == "timeout" ? .milliseconds(100) : .seconds(60),
        read: { _ in await gate.pause(); return Data([1]) }, encode: { data, _ in data }),
        let job = input.wrappedValue.photoReads.values.first else { throw CocoaError(.fileReadUnknown) }
      await gate.waitForArrival()
      let reopened = model.chatDraft(for: previous, from: run)
      if action == "timeout" { await job.deadline?.value }
      else { for read in reopened.wrappedValue.photoReads.values { read.cancel() } }
      let released = reopened.wrappedValue
      let expected = action == "timeout" ? ConnectionCopy.photoReadTimedOut : ConnectionCopy.photoReadCancelled
      checks.append(("draft.photo.\(action).promptlyReleases",
        !released.isReadingPhotos && released.photoReadIssue == expected &&
        released.text == "keep draft" && released.attachments == [extra] && run.outbox.isEmpty))
      let retry = DraftPhotoRead.start(into: reopened, count: 1,
        read: { _ in Data([2]) }, encode: { data, _ in data })
      await retry?.value
      await gate.release()
      await first.value
      let result = reopened.wrappedValue
      checks.append(("draft.photo.\(action).lateReadCannotPolluteRetry",
        result.photoReadIssue == nil && !result.isReadingPhotos && result.attachments.map(\.data) == [extra.data, Data([2])]))
    }

    let (merging, joined) = fixture("paired-reads", page: previous)
    let firstInput = merging.chatDraft(for: previous, from: joined)
    firstInput.wrappedValue.text = "one"
    let secondInput = merging.composerDraft(for: .conversation(next))
    let left = CatalogTestGate()
    let right = CatalogTestGate()
    guard let firstRead = DraftPhotoRead.start(into: firstInput, count: 1,
      read: { _ in await left.pause(); return Data([3]) }, encode: { data, _ in data }),
      let secondRead = DraftPhotoRead.start(into: secondInput, count: 1,
      read: { _ in await right.pause(); return Data([4]) }, encode: { data, _ in data }) else {
      throw CocoaError(.fileReadUnknown)
    }
    await left.waitForArrival()
    await right.waitForArrival()
    try report("next", to: joined, page: previous)
    merging.combineDrafts(for: previous, from: joined)
    await left.release()
    await firstRead.value
    let premature = merging.sendChatDraft(for: previous, from: joined)
    joined.deliveryTasks.values.forEach { $0.cancel() }
    checks.append(("draft.photo.mergedWaitsForBothReads", !premature && joined.outbox.isEmpty))
    await right.release()
    await secondRead.value
    let complete = merging.sendChatDraft(for: previous, from: joined)
    joined.deliveryTasks.values.forEach { $0.cancel() }
    checks.append(("draft.photo.mergedSendsBothOnce",
      complete && joined.outbox.count == 1 && joined.outbox.first?.routing.resume == "next" &&
      joined.outbox.first?.routing.attachments.map(\.dataBase64) == [Data([3]), Data([4])].map { $0.base64EncodedString() }))

    let (failed, rejectedRead) = fixture("photo-error", page: previous)
    let failedInput = failed.chatDraft(for: previous, from: rejectedRead)
    failedInput.wrappedValue.text = "still here"
    let failedTask = DraftPhotoRead.start(into: failedInput, count: 1, read: { _ in throw CocoaError(.fileReadUnknown) },
                                           encode: { data, _ in data })
    await failedTask?.value
    checks.append(("draft.photo.failureRetainsTextAndExplains",
      !failedInput.wrappedValue.isReadingPhotos && failedInput.wrappedValue.photoReadIssue != nil &&
      failedInput.wrappedValue.text == "still here" && rejectedRead.outbox.isEmpty))

    let (rotating, live) = fixture("rotate", page: previous)
    rotating.chatDraft(for: previous, from: live).wrappedValue = .init(text: "typing before handoff", attachments: [extra])
    try report("stale", to: live, page: previous, stale: true)
    checks.append(("draft.staleEventCannotMoveDraft",
      rotating.composerDraft(for: .conversation(previous)).wrappedValue.text == "typing before handoff"))
    try report("next", to: live, page: previous)
    let visible = rotating.chatDraft(for: previous, from: live).wrappedValue
    checks.append(("draft.liveRotationKeepsEditing",
      visible.text == "typing before handoff" && visible.attachments == [extra]))
    let sent = rotating.sendChatDraft(for: previous, from: live)
    live.deliveryTasks.values.forEach { $0.cancel() }
    checks.append(("draft.liveRotationSendsToNext",
      sent && live.outbox.first?.routing.resume == next.externalSessionId &&
      live.outbox.first?.routing.prompt == "typing before handoff" && live.outbox.first?.routing.attachments == [extra.wireValue]))
    _ = live.detachFocusedRun()
    rotating.composerDraft(for: .conversation(next)).wrappedValue.text = "next only"
    checks.append(("draft.oldPageCannotReadOrSendNext",
      rotating.chatDraft(for: previous, from: live).wrappedValue.text.isEmpty &&
      !rotating.sendChatDraft(for: previous, from: live) &&
      rotating.composerDraft(for: .conversation(next)).wrappedValue.text == "next only"))

    let (collision, bound) = fixture("collision", page: temporary)
    let saved = collision.composerDraft(for: .conversation(next))
    saved.wrappedValue = .init(text: "existing", attachments: files)
    collision.chatDraft(for: temporary, from: bound).wrappedValue = .init(text: "in progress", attachments: [extra])
    try report("next", to: bound, page: temporary)
    let active = collision.chatDraft(for: temporary, from: bound).wrappedValue
    checks.append(("draft.overflowKeepsBothAccessible",
      active.text == "in progress" && active.attachments == [extra] &&
      saved.wrappedValue.text == "existing" && saved.wrappedValue.attachments == files))
    let choices = collision.draftChoices(for: temporary, from: bound)
    collision.combineDrafts(for: temporary, from: bound)
    collision.switchDraft(for: temporary, from: bound)
    let second = collision.chatDraft(for: temporary, from: bound)
    checks.append(("draft.limitExplainedAndOtherDraftEditable",
      choices?.count == 2 && choices?.issue == ConnectionCopy.attachmentCountLimit &&
      second.wrappedValue.text == "existing" && second.wrappedValue.attachments == files))
    second.wrappedValue.attachments.removeLast()
    collision.combineDrafts(for: temporary, from: bound)
    let combined = collision.chatDraft(for: temporary, from: bound).wrappedValue
    checks.append(("draft.canCombineAfterRemovingAttachment",
      collision.draftChoices(for: temporary, from: bound) == nil && combined.text == "existing\n\nin progress" &&
      combined.attachments == Array(files.prefix(3)) + [extra]))

    let (chain, evolving) = fixture("chain", page: previous)
    let activeBinding = chain.chatDraft(for: previous, from: evolving)
    activeBinding.wrappedValue.text = "live"
    chain.composerDraft(for: .conversation(next)).wrappedValue.text = "saved B"
    try report("next", to: evolving, page: previous)
    try report("next", to: evolving, page: previous)
    try report("third", to: evolving, page: previous)
    activeBinding.wrappedValue.attachments.append(extra)
    let third = chain.chatDraft(for: previous, from: evolving).wrappedValue
    checks.append(("draft.onlyCurrentFollowsRepeatedRotation",
      third.text == "live" && third.attachments == [extra] &&
      chain.draftChoices(for: previous, from: evolving) == nil &&
      chain.composerDraft(for: .conversation(next)).wrappedValue.text == "saved B"))
    _ = evolving.detachFocusedRun()
    evolving.activeSessionIdentity = next
    let historySent = chain.sendChatDraft(for: next, from: evolving)
    evolving.deliveryTasks.values.forEach { $0.cancel() }
    checks.append(("draft.returnToIntermediateHistoryDoesNotSendThird",
      historySent && evolving.outbox.first?.routing.resume == "next" &&
      evolving.outbox.first?.routing.prompt == "saved B" && evolving.outbox.first?.routing.attachments.isEmpty == true &&
      chain.composerDraft(for: .conversation(previous.bound(to: "third"))).wrappedValue.text == "live"))

    let (separate, alternate) = fixture("separate", page: previous)
    separate.chatDraft(for: previous, from: alternate).wrappedValue.text = "active only"
    separate.composerDraft(for: .conversation(next)).wrappedValue.text = "independent only"
    try report("next", to: alternate, page: previous)
    let submitted = separate.sendChatDraft(for: previous, from: alternate)
    alternate.deliveryTasks.values.forEach { $0.cancel() }
    checks.append(("draft.oneSendNeverClearsIndependentDraft",
      submitted && alternate.outbox.first?.routing.prompt == "active only" &&
      alternate.outbox.first?.routing.resume == "next" &&
      separate.chatDraft(for: previous, from: alternate).wrappedValue.text == "independent only"))

    // Hold exactly the attachment binding that PhotosPicker retains across its
    // await. Complete it only after the visible input and selected host change.
    guard let gateway = connections.load() else { throw CocoaError(.fileReadUnknown) }
    let foreign = ExecutionTargetScope(gatewayHostId: gateway.hostId, targetId: "other-host",
      binding: String(repeating: "b", count: 64), hostId: "other-host", label: "other-host",
      gatewayIdentity: RemoteHistoryCache.catalogKey(connection: gateway))
    let foreignPage = SessionIdentity.opened(providerId: next.providerId, agentProfileId: next.agentProfileId,
      cwd: next.cwd, externalSessionId: "next", scope: foreign)
    for action in ["send", "switchEmpty", "mergeThenSend"] {
      let (model, local) = fixture("late-" + action, page: previous)
      model.chatDraft(for: previous, from: local).wrappedValue.text = "first"
      let second = model.composerDraft(for: .conversation(next))
      second.wrappedValue.text = "second"
      try report("next", to: local, page: previous)
      let first = model.chatDraft(for: previous, from: local)
      let pendingPhotos = (action == "mergeThenSend" ? second : first).attachments
      if action == "switchEmpty" {
        first.wrappedValue.text = ""
        model.switchDraft(for: previous, from: local)
      } else {
        if action == "mergeThenSend" { model.combineDrafts(for: previous, from: local) }
        let accepted = model.sendChatDraft(for: previous, from: local)
        local.deliveryTasks.values.forEach { $0.cancel() }
        guard accepted else { throw CocoaError(.fileWriteUnknown) }
        if action == "mergeThenSend" {
          model.chatDraft(for: previous, from: local).wrappedValue.text = "second"
        }
      }
      let submittedRoute = local.outbox.first?.routing
      model.targetCoordinator.select(foreign)
      let otherHostDraft = model.composerDraft(for: .conversation(foreignPage))
      otherHostDraft.wrappedValue.text = "other host"
      let photo = DraftAttachment(kind: .image, name: "later.jpg", mimeType: "image/jpeg", data: Data([1, 2]))
      pendingPhotos.wrappedValue.append(photo)
      pendingPhotos.wrappedValue.append(extra)
      model.targetCoordinator.select(model.targetCoordinator.localScope)
      let untouched = model.chatDraft(for: previous, from: local).wrappedValue
      checks.append(("draft.\(action).lateImportDoesNotContaminateOtherDraft",
        untouched.text == "second" && untouched.attachments.isEmpty &&
        otherHostDraft.wrappedValue.text == "other host" && otherHostDraft.wrappedValue.attachments.isEmpty &&
        local.outbox.first?.routing == submittedRoute && submittedRoute?.attachments.isEmpty != false))
      let count = model.draftChoices(for: previous, from: local)?.count
      model.switchDraft(for: previous, from: local)
      let recovered = model.chatDraft(for: previous, from: local).wrappedValue
      checks.append(("draft.\(action).lateImportRemainsReachable",
        count == 2 && recovered.text.isEmpty && recovered.attachments == [photo, extra]))
      model.switchDraft(for: previous, from: local)
      model.combineDrafts(for: previous, from: local)
      let joined = model.chatDraft(for: previous, from: local).wrappedValue
      checks.append(("draft.\(action).lateImportMergesOnce",
        model.draftChoices(for: previous, from: local) == nil && joined.text == "second" &&
        joined.attachments == [photo, extra] && pendingPhotos.wrappedValue == joined.attachments))
    }

    let (delayed, promoted) = fixture("empty-rotation", page: previous)
    let loading = delayed.chatDraft(for: previous, from: promoted).attachments
    delayed.composerDraft(for: .conversation(next)).wrappedValue.text = "already here"
    try report("next", to: promoted, page: previous)
    loading.wrappedValue.append(extra)
    let untouched = delayed.chatDraft(for: previous, from: promoted).wrappedValue
    delayed.switchDraft(for: previous, from: promoted)
    let arrived = delayed.chatDraft(for: previous, from: promoted).wrappedValue
    checks.append(("draft.emptyRotationNeverAppendsIntoIndependentDraft",
      untouched.text == "already here" && untouched.attachments.isEmpty &&
      arrived.text.isEmpty && arrived.attachments == [extra]))

    for full in [false, true] {
      let variant = full ? "overLimit" : "underLimit"
      let (recovery, owner) = fixture("independent-" + variant, page: previous)
      guard let client = owner.makeClient() else { throw CocoaError(.fileReadUnknown) }
      let originalFiles = full ? files : [files[0]]
      recovery.chatDraft(for: previous, from: owner).wrappedValue = .init(text: "first only", attachments: originalFiles)
      recovery.composerDraft(for: .conversation(next)).wrappedValue = .init(text: "separate second", attachments: [extra])
      try report("next", to: owner, page: previous)
      guard recovery.sendChatDraft(for: previous, from: owner), let sent = owner.outbox.first else {
        throw CocoaError(.fileWriteUnknown)
      }
      owner.deliveryFinished(sent, result: .uncertain("delivery_attempted"), client: client)
      owner.applyReconciledIntentStatus(intentId: sent.intentId, runId: nil, client: client)
      let waiting = recovery.waitingDraft(intentId: sent.intentId, from: owner)
      checks.append(("draft.\(variant).existingFilesAreNotWaitingAttachments",
        waiting?.wrappedValue.attachments.isEmpty != false))
      let issue = recovery.restoreUncertainSend(intentId: sent.intentId, from: owner)
      let returned = recovery.chatDraft(for: previous, from: owner).wrappedValue
      checks.append(("draft.\(variant).unconfirmedSendRestoresSeparately",
        issue == nil && owner.outbox.isEmpty && recovery.draftChoices(for: previous, from: owner)?.count == 2 &&
        returned.text == "first only" && returned.attachments.map(\.wireValue) == originalFiles.map(\.wireValue)))
      let resent = recovery.sendChatDraft(for: previous, from: owner)
      owner.deliveryTasks.values.forEach { $0.cancel() }
      let remaining = recovery.chatDraft(for: previous, from: owner).wrappedValue
      checks.append(("draft.\(variant).resendIncludesOnlyReturnedDraft",
        resent && owner.outbox.first?.intentId != sent.intentId && owner.outbox.first?.routing == sent.routing &&
        remaining.text == "separate second" && remaining.attachments == [extra]))
    }

    let (waiting, store) = fixture("waiting", page: temporary)
    guard let client = store.makeClient() else { throw CocoaError(.fileReadUnknown) }
    let routing = RemoteRunClient.Routing(cwd: next.cwd, providerId: next.providerId, agentProfileId: next.agentProfileId,
                                          prompt: "original", resume: next.externalSessionId, attachments: files.map(\.wireValue))
    let pending = PendingSubmission(intentId: "assigned", routing: routing, identity: temporary,
                                    uncertainty: "delivery_attempted", attempted: true)
    store.outbox = [pending]
    store.pendingSubmission = pending
    store.liveExternalSessionId = next.externalSessionId
    guard store.persistOutbox([pending]) else { throw CocoaError(.fileWriteUnknown) }
    store.applyReconciledIntentStatus(intentId: pending.intentId, runId: nil, client: client)
    let input = waiting.chatDraft(for: temporary, from: store)
    input.wrappedValue = .init(text: "later", attachments: [extra])
    let issue = waiting.restoreUncertainSend(intentId: pending.intentId, from: store)
    let editor = waiting.waitingDraft(intentId: pending.intentId, from: store)
    checks.append(("draft.awaitingFollowUpEditsComposerAttachments",
      issue != nil && store.outbox == [pending] && editor?.wrappedValue.attachments == [extra]))
    editor?.wrappedValue.attachments.removeAll { $0.id == extra.id }
    let retry = waiting.restoreUncertainSend(intentId: pending.intentId, from: store)
    checks.append(("draft.awaitingFollowUpCanRecoverAfterEditing",
      retry == nil && input.wrappedValue.text == "later\n\noriginal" &&
      input.wrappedValue.attachments.map(\.wireValue) == routing.attachments && store.outbox.isEmpty))
    let recoveredSent = waiting.sendChatDraft(for: temporary, from: store)
    store.deliveryTasks.values.forEach { $0.cancel() }
    checks.append(("draft.recoveredFollowUpSendsVisibleContents",
      recoveredSent && store.outbox.first?.routing.resume == next.externalSessionId &&
      store.outbox.first?.routing.prompt == "later\n\noriginal" &&
      store.outbox.first?.routing.attachments == routing.attachments))
    return checks
  }
}
#endif
