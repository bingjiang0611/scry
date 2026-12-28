import Foundation
import RemoteTransport

#if DEBUG
private let pairingCheckAnchor = "-----BEGIN CERTIFICATE-----\nfixture\n-----END CERTIFICATE-----"
private let oldPairingHostId = "00000000-0000-4000-8000-000000000010"
private let newPairingHostId = "00000000-0000-4000-8000-000000000011"

private enum PairingCheckError: Error { case cleanupFailed }

@MainActor
private final class PairingFixtureState {
  var prove: @MainActor (PairingCode, String) async throws -> PairingProgress = { _, _ in .denied(code: "fixture") }
  var refresh: @MainActor (PairingCode, String) async throws -> PairingProgress = { _, _ in .denied(code: "fixture") }
  var proveCalls = 0
  var saveAttempts = 0
  var savedCertificates: [String] = []
  var saveError: Error?
  var clearAttempts = 0
  var clearedCredentials = 0
  var clearError: Error?

  func dependencies() -> PairingDependencies {
    PairingDependencies(
      prove: { [self] code, label in
        proveCalls += 1
        return try await prove(code, label)
      },
      refresh: { [self] code, label in try await refresh(code, label) },
      saveGrantedCertificate: { [self] certificate in
        saveAttempts += 1
        if let saveError { throw saveError }
        savedCertificates.append(certificate)
      },
      clearCredentials: { [self] in
        clearAttempts += 1
        if let clearError { throw clearError }
        clearedCredentials += 1
      },
      resumeObservation: { _ in }) // Do not prewarm a real transport after the fixture commits.
  }
}

private actor PairingTestGate {
  private var arrived = false
  private var arrival: CheckedContinuation<Void, Never>?
  private var waiter: CheckedContinuation<Void, Never>?

  func pause() async {
    arrived = true
    arrival?.resume(); arrival = nil
    await withCheckedContinuation { waiter = $0 }
  }

  func waitForArrival() async {
    if arrived { return }
    await withCheckedContinuation { arrival = $0 }
  }

  func release() {
    waiter?.resume(); waiter = nil
  }
}

@MainActor
private struct PairingHarness {
  let model: AppModel
  let state: PairingFixtureState
  let connections: RemoteConnectionStore
  let defaults: UserDefaults
  let suite: String

  var runStore: RemoteRunStore { model.targetCoordinator.localStore }

  func cleanup() { defaults.removePersistentDomain(forName: suite) }
}

@MainActor
private func makePairingHarness(directory: URL, connection: RemoteConnection? = nil) -> PairingHarness {
  let suite = "ScryPairingUnpair.\(UUID().uuidString)"
  let defaults = UserDefaults(suiteName: suite)!
  let connections = RemoteConnectionStore(defaults: defaults)
  if let connection { connections.save(connection) }
  let state = PairingFixtureState()
  let model = AppModel(connections: connections,
    historyDisk: RemoteHistoryCache(directory: directory.appendingPathComponent("history")),
    stateDirectory: directory.appendingPathComponent("state"),
    push: PushRegistrationController(defaults: defaults,
      keychain: RemoteKeychain(service: "ScryPairingCheck.\(suite)"), connections: connections),
    pairingDependencies: state.dependencies())
  return PairingHarness(model: model, state: state, connections: connections, defaults: defaults, suite: suite)
}

private func oldPairingConnection() -> RemoteConnection {
  RemoteConnection(relayHost: "old.invalid", relayPort: 443, relayTLS: "system",
    hostId: oldPairingHostId, anchorPEM: pairingCheckAnchor, deviceId: "old-device")
}

private func pairingCodeString(relayHost: String = "new.invalid", relayPort: Int = 443,
                               hostId: String = newPairingHostId, anchorPEM: String = pairingCheckAnchor) -> String {
  let payload: [String: Any] = [
    "relayHost": relayHost, "relayPort": relayPort, "relayTLS": "system",
    "hostId": hostId, "pairingId": "00000000-0000-4000-8000-000000000002",
    "secret": String(repeating: "A", count: 43), "anchorPEM": anchorPEM
  ]
  return "scry1:" + PairingCode.base64urlEncode(try! JSONSerialization.data(withJSONObject: payload))
}

@MainActor
private func settleMainActor() async {
  await Task { @MainActor in }.value
  await Task { @MainActor in }.value
}

@MainActor
private func waitForPairingState(_ condition: @MainActor () -> Bool) async -> Bool {
  for _ in 0..<200 {
    if condition() { return true }
    await Task.yield()
    if condition() { return true }
    try? await Task.sleep(nanoseconds: 500_000)
  }
  return condition()
}

extension RemoteRunStore {
  // Local pairing commit/unpair serialization. Real AppModel, store, coordinator
  // and history cache run against an isolated defaults suite/directory; pairing
  // network/credential side effects use the injected fixture, never real keys.
  @MainActor static func selfTestPairingUnpair(directory: URL) async throws -> [(String, Bool)] {
    let old = oldPairingConnection()
    var checks: [(String, Bool)] = []

    do {
      let h = makePairingHarness(directory: directory.appendingPathComponent("blocks-new"), connection: old)
      defer { h.cleanup() }
      let gate = PairingTestGate()
      h.model.targetCoordinator.clearHistoryCacheWait = { await gate.pause() }
      h.state.prove = { _, _ in .paired(deviceId: "new-device", certificatePEM: "NEW-CERT") }
      let unpair = Task { @MainActor in await h.model.destructiveUnpair(runStore: h.runStore) }
      await gate.waitForArrival()
      h.model.beginPair(scanned: pairingCodeString(), runStore: h.runStore)
      await settleMainActor()
      let blocked = h.model.pairing == .failed(.init(message: ConnectionCopy.pairingUnavailableWhileUnpairing))
        && h.state.proveCalls == 0 && h.connections.load() == old && h.model.destructiveUnpairInProgress
      await gate.release()
      await unpair.value
      let completed = h.connections.load() == nil && h.state.clearedCredentials == 1
        && h.state.savedCertificates.isEmpty && h.model.link == .notPaired
        && h.model.pairing == .idle && !h.model.destructiveUnpairInProgress
      checks.append(("unpair.blocksConcurrentPairingCommit", blocked && completed))
    }

    do {
      let h = makePairingHarness(directory: directory.appendingPathComponent("blocks-migration"), connection: old)
      defer { h.cleanup() }
      let gate = PairingTestGate()
      h.model.targetCoordinator.clearHistoryCacheWait = { await gate.pause() }
      h.state.prove = { _, _ in .denied(code: "device_key_already_registered") }
      let unpair = Task { @MainActor in await h.model.destructiveUnpair(runStore: h.runStore) }
      await gate.waitForArrival()
      let migrated = pairingCodeString(relayHost: "new-route.invalid", hostId: old.hostId, anchorPEM: old.anchorPEM)
      h.model.beginPair(scanned: migrated, runStore: h.runStore)
      await settleMainActor()
      let blocked = h.model.pairing == .failed(.init(message: ConnectionCopy.pairingUnavailableWhileUnpairing))
        && h.state.proveCalls == 0 && h.connections.load() == old && h.state.savedCertificates.isEmpty
      await gate.release()
      await unpair.value
      let completed = h.connections.load() == nil && h.state.clearedCredentials == 1
      checks.append(("unpair.blocksConcurrentRoutingMigration", blocked && completed))
    }

    do {
      let h = makePairingHarness(directory: directory.appendingPathComponent("late-during-cleanup"), connection: old)
      defer { h.cleanup() }
      let proveGate = PairingTestGate()
      h.state.prove = { _, _ in
        await proveGate.pause()
        return .paired(deviceId: "new-device", certificatePEM: "NEW-CERT")
      }
      h.model.beginPair(scanned: pairingCodeString(), runStore: h.runStore)
      await proveGate.waitForArrival()
      let clearGate = PairingTestGate()
      h.model.targetCoordinator.clearHistoryCacheWait = { await clearGate.pause() }
      let unpair = Task { @MainActor in await h.model.destructiveUnpair(runStore: h.runStore) }
      await clearGate.waitForArrival()
      await proveGate.release()
      await settleMainActor()
      let noCommitDuringCleanup = h.connections.load() == old && h.state.savedCertificates.isEmpty
        && h.state.clearedCredentials == 0
      await clearGate.release()
      await unpair.value
      let completed = h.connections.load() == nil && h.state.savedCertificates.isEmpty
        && h.state.clearedCredentials == 1 && h.model.link == .notPaired
      checks.append(("unpair.latePairedResultCannotCommitDuringCleanup",
                     noCommitDuringCleanup && completed))
    }

    do {
      let h = makePairingHarness(directory: directory.appendingPathComponent("failed-cleanup"), connection: old)
      defer { h.cleanup() }
      let proveGate = PairingTestGate()
      h.state.prove = { _, _ in
        await proveGate.pause()
        return .paired(deviceId: "new-device", certificatePEM: "NEW-CERT")
      }
      h.model.beginPair(scanned: pairingCodeString(), runStore: h.runStore)
      await proveGate.waitForArrival()
      h.state.clearError = PairingCheckError.cleanupFailed
      await h.model.destructiveUnpair(runStore: h.runStore)
      let failed = h.model.destructiveActionError != nil && !h.model.destructiveUnpairInProgress
        && h.connections.load() == old && h.state.savedCertificates.isEmpty
        && h.state.clearAttempts == 1 && h.model.pairing == .idle
      await proveGate.release()
      await settleMainActor()
      let lateIgnored = h.connections.load() == old && h.state.savedCertificates.isEmpty
        && h.model.pairing == .idle
      h.state.clearError = nil
      await h.model.destructiveUnpair(runStore: h.runStore)
      let retried = h.model.destructiveActionError == nil && h.connections.load() == nil
        && h.state.clearAttempts == 2 && h.state.clearedCredentials == 1
        && h.model.pairing == .idle && h.model.link == .notPaired
      checks.append(("unpair.failedCleanupIsRetryableAndRejectsLatePairing",
                     failed && lateIgnored && retried))
    }

    do {
      let h = makePairingHarness(directory: directory.appendingPathComponent("reject-before-write"), connection: old)
      defer { h.cleanup() }
      let proveGate = PairingTestGate()
      h.state.prove = { _, _ in
        await proveGate.pause()
        return .paired(deviceId: "new-device", certificatePEM: "NEW-CERT")
      }
      h.model.beginPair(scanned: pairingCodeString(), runStore: h.runStore)
      await proveGate.waitForArrival()
      let identity = SessionIdentity.new(providerId: "codex", cwd: "/fixture")
      h.runStore.outbox = [PendingSubmission(intentId: "pending-before-commit",
        routing: .init(cwd: "/fixture", providerId: "codex", agentProfileId: nil, prompt: "pending"),
        identity: identity)]
      await proveGate.release()
      let rejected = await waitForPairingState {
        if case .failed = h.model.pairing { return true }
        return false
      }
      let preserved = h.connections.load() == old && h.state.saveAttempts == 0
        && h.state.savedCertificates.isEmpty
      checks.append(("pairing.rejectedReplacementDoesNotWriteGrantedCertificate",
                     rejected && preserved))
      h.runStore.outbox = []
    }

    do {
      let h = makePairingHarness(directory: directory.appendingPathComponent("migration"), connection: old)
      defer { h.cleanup() }
      h.state.prove = { _, _ in .denied(code: "device_key_already_registered") }
      let migrated = pairingCodeString(relayHost: "new-route.invalid", relayPort: 8443,
        hostId: old.hostId, anchorPEM: old.anchorPEM)
      h.model.beginPair(scanned: migrated, runStore: h.runStore)
      let committed = await waitForPairingState { h.connections.load()?.relayHost == "new-route.invalid" }
      let current = h.connections.load()
      let ok = committed && current?.relayPort == 8443 && current?.hostId == old.hostId
        && current?.deviceId == old.deviceId && current?.anchorPEM == old.anchorPEM
        && h.state.savedCertificates.isEmpty && h.state.saveAttempts == 0
      checks.append(("pairing.routingMigrationKeepsGrantWithoutCredentialWrite", ok))
      h.model.cancelPairing()
    }

    do {
      let h = makePairingHarness(directory: directory.appendingPathComponent("new-grant"), connection: old)
      defer { h.cleanup() }
      h.state.prove = { _, _ in .paired(deviceId: "new-device", certificatePEM: "NEW-CERT") }
      h.model.beginPair(scanned: pairingCodeString(), runStore: h.runStore)
      let committed = await waitForPairingState { h.connections.load()?.hostId == newPairingHostId }
      let current = h.connections.load()
      let ok = committed && current?.deviceId == "new-device" && current?.relayHost == "new.invalid"
        && h.state.savedCertificates == ["NEW-CERT"] && h.state.saveAttempts == 1
      checks.append(("pairing.newGrantCommitsCertificateAndDescriptor", ok))
      h.model.cancelPairing()
    }

    checks += try await checkPairingDuringPhotoRead(directory: directory)
    return checks
  }

  private static func checkPairingDuringPhotoRead(directory: URL) async throws -> [(String, Bool)] {
    let old = oldPairingConnection()
    let note = DraftAttachment(kind: .text, name: "keep.txt", mimeType: "text/plain", data: Data("keep".utf8))
    let photo = Data([1, 2, 3])
    let other = SessionIdentity.opened(providerId: "pi", cwd: "/repo", externalSessionId: "independent")
    var checks: [(String, Bool)] = []
    for scenario in ["complete", "cancel", "timeout", "saveFailure", "sameIDs", "newDevice", "newHost", "newAnchor"] {
      let h = makePairingHarness(directory: directory.appendingPathComponent("photos-" + scenario), connection: old)
      defer { h.cleanup() }
      let scope = h.model.targetCoordinator.localScope
      let before = h.model.composerDraft(for: .newTask(scope))
      before.wrappedValue = .init(text: "keep", attachments: [note])
      let independent = h.model.composerDraft(for: .conversation(other))
      independent.wrappedValue.text = "unrelated"
      let gate = PairingTestGate()
      guard let read = DraftPhotoRead.start(into: before, count: 1,
        timeout: scenario == "timeout" ? .milliseconds(500) : .seconds(60),
        read: { _ in await gate.pause(); return photo }, encode: { data, _ in data }),
        let job = before.wrappedValue.photoReads.values.first else { throw CocoaError(.fileReadUnknown) }
      await gate.waitForArrival()
      let routeOnly = ["complete", "cancel", "timeout"].contains(scenario)
      let device = scenario == "newDevice" ? "other-device" : old.deviceId
      let host = scenario == "newHost" ? newPairingHostId : old.hostId
      let anchor = scenario == "newAnchor" ? old.anchorPEM.replacingOccurrences(of: "fixture", with: "other") : old.anchorPEM
      h.state.prove = { _, _ in
        routeOnly ? .denied(code: "device_key_already_registered") : .paired(deviceId: device, certificatePEM: "NEW-CERT")
      }
      if scenario == "saveFailure" { h.state.saveError = PairingCheckError.cleanupFailed }
      h.model.beginPair(scanned: pairingCodeString(relayHost: "changed.invalid", relayPort: 8443,
        hostId: host, anchorPEM: anchor), runStore: h.runStore)
      let finished = await waitForPairingState {
        if case .failed = h.model.pairing { return true }
        if case .paired = h.model.pairing { return true }
        return false
      }
      h.model.cancelPairing()
      let newScope = h.model.targetCoordinator.localScope
      let reopened = h.model.composerDraft(for: .newTask(newScope))
      let unchanged = routeOnly || scenario == "saveFailure"
      if scenario == "timeout" { await job.deadline?.value }
      if scenario == "cancel" { for read in reopened.wrappedValue.photoReads.values { read.cancel() } }
      if !unchanged {
        checks.append(("pairing.photo.\(scenario).invalidatedBeforeOldReadReturns",
          finished && h.state.savedCertificates == ["NEW-CERT"] && !before.wrappedValue.isReadingPhotos &&
          before.wrappedValue.text == "keep" && before.wrappedValue.attachments == [note]))
        before.wrappedValue.text = "stale edit"
      }
      await gate.release()
      await read.value
      let result = reopened.wrappedValue
      if unchanged {
        let received = scenario == "complete" || scenario == "saveFailure"
        let expected = received ? [note.data, photo] : [note.data]
        let committed = routeOnly ? h.connections.load()?.relayHost == "changed.invalid" : h.connections.load() == old
        let issue = scenario == "timeout" ? ConnectionCopy.photoReadTimedOut :
          (scenario == "cancel" ? ConnectionCopy.photoReadCancelled : nil)
        checks.append(("pairing.photo.\(scenario).keepsDraftAndReleases",
          finished && committed && scope == newScope && !result.isReadingPhotos && result.text == "keep" &&
          result.attachments.map(\.data) == expected && result.photoReadIssue == issue &&
          h.model.composerDraft(for: .conversation(other)).wrappedValue.text == "unrelated"))
        h.runStore.chosen = .init(path: "/repo", label: "repo")
        h.runStore.applyProviderControls(.init(id: "pi", label: "Pi", available: true), cwd: "/repo")
        let sent = h.model.sendChatDraft(for: nil, from: h.runStore)
        h.runStore.deliveryTasks.values.forEach { $0.cancel() }
        checks.append(("pairing.photo.\(scenario).canSend",
          sent && h.runStore.outbox.count == 1 && h.runStore.outbox.first?.routing.prompt == "keep" &&
          h.runStore.outbox.first?.routing.attachments.map(\.dataBase64) == expected.map { $0.base64EncodedString() }))
      } else {
        let same = scenario == "sameIDs"
        let independentNow = h.model.composerDraft(for: .conversation(other)).wrappedValue
        let isolated = same
          ? result.text == "keep" && result.attachments == [note] && independentNow.text == "unrelated"
          : result.isEmpty && independentNow.isEmpty
        checks.append(("pairing.photo.\(scenario).separatesAuthority",
          finished && (scope == newScope) == same && isolated && !result.isReadingPhotos &&
          before.wrappedValue.text == "keep" && before.wrappedValue.attachments == [note] &&
          independent.wrappedValue.text == "unrelated"))
        if same {
          let retry = DraftPhotoRead.start(into: reopened, count: 1, read: { _ in Data([4]) }, encode: { data, _ in data })
          await retry?.value
          checks.append(("pairing.photo.sameIDs.newBindingCanImport",
            reopened.wrappedValue.attachments.map(\.data) == [note.data, Data([4])] && !reopened.wrappedValue.isReadingPhotos))
        }
      }
    }
    for fails in [false, true] {
      let h = makePairingHarness(directory: directory.appendingPathComponent("unpair-photos-\(fails)"), connection: old)
      defer { h.cleanup() }
      let input = h.model.composerDraft(for: .newTask(h.model.targetCoordinator.localScope))
      input.wrappedValue.text = "prior"
      let gate = PairingTestGate()
      guard let read = DraftPhotoRead.start(into: input, count: 1, read: { _ in await gate.pause(); return photo },
                                             encode: { data, _ in data }) else { throw CocoaError(.fileReadUnknown) }
      await gate.waitForArrival()
      if fails { h.state.clearError = PairingCheckError.cleanupFailed }
      await h.model.destructiveUnpair(runStore: h.runStore)
      let released = !input.wrappedValue.isReadingPhotos && h.connections.load() == nil
      if !fails {
        h.state.prove = { _, _ in .paired(deviceId: old.deviceId, certificatePEM: "REISSUED") }
        h.model.beginPair(scanned: pairingCodeString(hostId: old.hostId), runStore: h.runStore)
        _ = await waitForPairingState { h.connections.load()?.deviceId == old.deviceId }
        h.model.cancelPairing()
      }
      await gate.release()
      await read.value
      let now = h.model.composerDraft(for: .newTask(h.model.targetCoordinator.localScope)).wrappedValue
      if fails {
        checks.append(("pairing.photo.failedUnpairKeepsRead",
          h.connections.load() == old && now.text == "prior" && now.attachments.map(\.data) == [photo] && !now.isReadingPhotos))
      } else {
        checks.append(("pairing.photo.unpairAndRebindNeverReusesOldRead",
          released && h.state.savedCertificates == ["REISSUED"] && now.isEmpty && input.wrappedValue.attachments.isEmpty))
      }
    }
    return checks
  }
}
#endif
