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
      })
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

    return checks
  }
}
#endif
