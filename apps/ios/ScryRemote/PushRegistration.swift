import Observation
import UIKit
import UserNotifications
import RemoteTransport

// Visual fixtures and offline checks may run inside a paired installation.
// Keep the opt-in transport probes and normal debug launches on the live path.
private let pushEnabledForLaunch: Bool = {
  #if DEBUG
  let offline: Set<String> = ["-uiPreview", "-selfTest", "-historyCacheTest", "-catalogRefreshChecks"]
  return offline.isDisjoint(with: ProcessInfo.processInfo.arguments)
  #else
  return true
  #endif
}()

// UIKit delivers the APNs device token only to the application delegate. The
// app has no other delegate, so this one forwards the token to the observable
// controller without retaining any token in defaults or logs.
final class PushAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
  static var onToken: ((String) -> Void)?
  static var onFailure: ((Error) -> Void)?

  func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
    if pushEnabledForLaunch { UNUserNotificationCenter.current().delegate = self }
    return true
  }

  func application(_ application: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data) {
    let hex = deviceToken.map { String(format: "%02x", $0) }.joined()
    Self.onToken?(hex)
  }

  func application(_ application: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
    Self.onFailure?(error)
  }

  // The notification itself carries only a fixed summary; foreground display
  // follows the same system permission the user already granted.
  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification,
                              withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
    completionHandler([.banner, .sound])
  }
}

private enum PushRevocationAttemptOutcome: Equatable, Sendable {
  case confirmed(G0Transport.FleetPushRegistrationState)
  case unconfirmed(G0Transport.FleetPushRevocationFailure)
}

// A revoke error never proves the old binding was removed. It is persisted as
// one bounded reason code so the pending record stays non-sensitive and the UI
// can ask for Mac-side revocation when credentials are gone.
private func classifyPushRevocationError(_ error: Error) -> G0Transport.FleetPushRevocationFailure {
  if error is RemoteRunClient.ClientError { return .missingCredentials }
  return G0Transport.FleetPushRevocationFailure.classify(error)
}

// APNs opt-in is a host-side binding for this paired device fingerprint. The
// controller never uploads a token without an authenticated paired connection,
// never stores the token in preferences, and reports host/transport failures
// without claiming registration.
@MainActor
@Observable
final class PushRegistrationController {
  // The UIKit delegate forwards the process-wide APNs token here; AppModel
  // uses this instance by default while tests may construct isolated ones.
  static let shared = PushRegistrationController()

  enum State: Equatable {
    case notPaired
    case disabled
    case hostDisabled(reason: String?)
    case requestingPermission
    case awaitingToken
    case registering
    case registered
    case denied
    case unsupported
    case failed(code: String)
  }

  private(set) var state: State = .notPaired
  private(set) var hostState: G0Transport.FleetPushRegistrationState?
  private(set) var pendingRevocations = G0Transport.FleetPushPendingRevocations()
  private(set) var busy = false

  @ObservationIgnored private let defaults: UserDefaults?
  @ObservationIgnored private let keychain: RemoteKeychain
  @ObservationIgnored private let connections: RemoteConnectionStore?
  @ObservationIgnored private let optInKey = "com.scry.remote.pushEnabled"
  @ObservationIgnored private let optInIdentityKey = "com.scry.remote.pushEnabledIdentity"
  @ObservationIgnored private let pendingRevocationsKey = "com.scry.remote.pushPendingRevocations"
  // In-memory only: a fresh process re-registers with APNs on foreground so a
  // rotated token is bound, while repeated foregrounds skip duplicate uploads.
  @ObservationIgnored private var uploadedToken: String?
  @ObservationIgnored private var uploadedConnection: RemoteConnection?
  // Operations run one at a time on the main actor. APNs token callbacks
  // enqueue an upload instead of racing refresh/enable/disable, and only the
  // newest token is kept while an upload is in flight.
  @ObservationIgnored private var queueTail: Task<Void, Never>?
  @ObservationIgnored private var queuedOperations = 0
  @ObservationIgnored private var pendingToken: String?
  @ObservationIgnored private var uploadQueued = false
  @ObservationIgnored private var lifecycleEpoch = 0
  @ObservationIgnored private var apnsRegistrationRequested = false

  init(defaults: UserDefaults? = nil, keychain: RemoteKeychain = RemoteKeychain(),
       connections: RemoteConnectionStore? = nil) {
    self.keychain = keychain
    guard pushEnabledForLaunch else {
      self.defaults = nil
      self.connections = nil
      return
    }
    let defaults = defaults ?? .standard
    let connections = connections ?? RemoteConnectionStore()
    self.defaults = defaults
    self.connections = connections
    var loadedPending = G0Transport.FleetPushPendingRevocations.decoded(
      from: defaults.data(forKey: pendingRevocationsKey))
    let legacyOptIn = defaults.bool(forKey: optInKey)
    let storedOptIn = G0Transport.FleetPushOptInRecord.decoded(from: defaults.data(forKey: optInIdentityKey))
    if legacyOptIn, storedOptIn == nil {
      if let connection = connections.load() {
        // A pre-identity opt-in cannot be trusted as an active opt-in. Preserve
        // that the old pairing may be bound so offline unpair still attempts
        // revocation and shows the Mac-side reminder.
        let legacyIdentity = G0Transport.FleetPushRevocationIdentity(hostId: connection.hostId,
                                                                     deviceId: connection.deviceId)
        var migrated = loadedPending
        migrated.migrateLegacyOptIn(identity: legacyIdentity, host: connection.relayHost)
        if let data = migrated.encodedData() {
          loadedPending = migrated
          defaults.set(data, forKey: pendingRevocationsKey)
          defaults.set(false, forKey: optInKey)
          defaults.removeObject(forKey: optInIdentityKey)
        }
      } else {
        defaults.set(false, forKey: optInKey)
        defaults.removeObject(forKey: optInIdentityKey)
      }
    } else if !legacyOptIn {
      defaults.removeObject(forKey: optInIdentityKey)
    }
    pendingRevocations = loadedPending
    if loadedPending.isEmpty { defaults.removeObject(forKey: pendingRevocationsKey) }
    state = connections.load() == nil ? .notPaired : .disabled
  }

  var isOptedIn: Bool {
    guard let defaults, defaults.bool(forKey: optInKey),
          let record = G0Transport.FleetPushOptInRecord.decoded(from: defaults.data(forKey: optInIdentityKey)),
          let connection = connections?.load() else { return false }
    return record.isActive(for: identity(for: connection))
  }
  var isRegistered: Bool { state == .registered }

  private func setOptedIn(_ optedIn: Bool, for connection: RemoteConnection?) {
    guard let defaults else { return }
    if optedIn, let connection,
       let data = G0Transport.FleetPushOptInRecord(identity: identity(for: connection),
                                                   host: connection.relayHost).encodedData() {
      // Persist the identity before publishing the switch: an interruption
      // between the two writes must not look like a pre-identity legacy opt-in.
      defaults.set(data, forKey: optInIdentityKey)
      defaults.set(true, forKey: optInKey)
    } else {
      defaults.set(false, forKey: optInKey)
      defaults.removeObject(forKey: optInIdentityKey)
    }
  }

  private func reconcileOptIn(connection: RemoteConnection?) {
    guard let defaults else { return }
    let optedIn = defaults.bool(forKey: optInKey)
    let stored = G0Transport.FleetPushOptInRecord.decoded(from: defaults.data(forKey: optInIdentityKey))
    guard optedIn, let stored else {
      if optedIn || stored != nil { setOptedIn(false, for: nil) }
      return
    }
    // A routing-only update for the same host/device identity keeps the switch.
    if stored.isActive(for: connection.map { identity(for: $0) }) { return }
    // The paired identity changed while push was enabled. The new pairing's
    // credentials cannot revoke the old binding, so keep a Mac-side reminder
    // for the old identity before clearing local state and APNs registration.
    var next = pendingRevocations
    if next.recordManualMacRevoke(identity: stored.identity, host: stored.host ?? "",
                                  reason: .missingCredentials) {
      persistPendingRevocations(next)
    }
    setOptedIn(false, for: nil)
    pendingToken = nil
    apnsRegistrationRequested = false
    UIApplication.shared.unregisterForRemoteNotifications()
  }

  private func client(for connection: RemoteConnection) -> RemoteRunClient {
    RemoteRunClient(connection: connection, keychain: keychain)
  }

  private func enqueue<T: Sendable>(_ work: @escaping @MainActor () async -> T) async -> T {
    queuedOperations += 1
    busy = true
    defer {
      queuedOperations -= 1
      busy = queuedOperations > 0
    }
    let previous = queueTail
    let task = Task { @MainActor () -> T in
      _ = await previous?.value
      return await work()
    }
    queueTail = Task { @MainActor in _ = await task.value }
    return await task.value
  }

  private func clearUploadCache(for connection: RemoteConnection) {
    if uploadedConnection == connection {
      uploadedToken = nil
      uploadedConnection = nil
    }
  }

  private func identity(for connection: RemoteConnection) -> G0Transport.FleetPushRevocationIdentity {
    G0Transport.FleetPushRevocationIdentity(hostId: connection.hostId, deviceId: connection.deviceId)
  }

  // Keychain reads are three-state: removed credentials and a temporarily
  // unavailable keychain must not collapse into the same "no credentials".
  private func credentialState() -> G0Transport.FleetPushCredentialState {
    do {
      let key = try keychain.load(.deviceKey)
      let certificate = try keychain.load(.grantedCert)
      return key != nil && certificate != nil ? .present : .absent
    } catch {
      return .unavailable
    }
  }

  private func persistPendingRevocations(_ next: G0Transport.FleetPushPendingRevocations) {
    guard let defaults, next != pendingRevocations else { return }
    pendingRevocations = next
    if next.isEmpty {
      defaults.removeObject(forKey: pendingRevocationsKey)
    } else if let data = next.encodedData() {
      defaults.set(data, forKey: pendingRevocationsKey)
    }
  }

  private func resolveConfirmedRevocation(identity: G0Transport.FleetPushRevocationIdentity,
                                          receipt: G0Transport.FleetPushRegistrationState) {
    var next = pendingRevocations
    guard next.resolveConfirmedRevocation(identity: identity, receipt: receipt) else { return }
    persistPendingRevocations(next)
  }

  private func resolveReplacedByRegistration(identity: G0Transport.FleetPushRevocationIdentity,
                                             receipt: G0Transport.FleetPushRegistrationState) {
    var next = pendingRevocations
    guard next.resolveReplacedByRegistration(identity: identity, receipt: receipt) else { return }
    persistPendingRevocations(next)
  }

  private func recordPendingRevocation(identity: G0Transport.FleetPushRevocationIdentity,
                                       host: String, reason: G0Transport.FleetPushRevocationFailure) {
    var next = pendingRevocations
    next.recordUnconfirmed(identity: identity, host: host, reason: reason)
    persistPendingRevocations(next)
  }

  private func noteUnconfirmedIfPending(identity: G0Transport.FleetPushRevocationIdentity,
                                        reason: G0Transport.FleetPushRevocationFailure) {
    var next = pendingRevocations
    guard next.noteUnconfirmedIfPending(identity: identity, reason: reason) else { return }
    persistPendingRevocations(next)
  }

  // A revocation request that settled after the pairing lifecycle changed. A
  // repaired pairing that now owns the same identity is the current device, so
  // never add an automatic retry or a Mac-side reminder for it; any other
  // current pairing (or none) keeps the old identity as a manual reminder.
  private func settleStaleRevocation(identity: G0Transport.FleetPushRevocationIdentity,
                                     host: String, reason: G0Transport.FleetPushRevocationFailure) {
    let current = connections?.load()
    let currentIdentity = current.map { self.identity(for: $0) }
    var next = pendingRevocations
    if next.recordStaleUnconfirmed(identity: identity, host: host, reason: reason,
                                   current: currentIdentity) {
      persistPendingRevocations(next)
    }
    if currentIdentity != identity { reconcilePendingRevocations(connection: current) }
  }

  private func isCurrent(_ connection: RemoteConnection, epoch: Int) -> Bool {
    epoch == lifecycleEpoch && connections?.load() == connection
  }

  private func reconcilePendingRevocations(connection: RemoteConnection?) {
    var next = pendingRevocations
    next.reconcile(current: connection.map { identity(for: $0) },
                   credentials: connection == nil ? .absent : credentialState())
    persistPendingRevocations(next)
  }

  private func unregisterAPNsIfNeeded() {
    let shouldUnregister = apnsRegistrationRequested || isOptedIn || hostState?.registered == true || state == .registered
    guard shouldUnregister else { return }
    apnsRegistrationRequested = false
    UIApplication.shared.unregisterForRemoteNotifications()
  }

  // Bounded best-effort unbind. Revoke is idempotent, so it is called directly
  // without a status precheck; only the revoke receipt's registered=false
  // confirms removal. A status read can report unregistered for an
  // environment/bundle mismatch while the old binding still exists.
  private func attemptRevocation(connection: RemoteConnection) async -> PushRevocationAttemptOutcome {
    let client = client(for: connection)
    return await withTaskGroup(of: PushRevocationAttemptOutcome.self) { group in
      group.addTask {
        do {
          let receipt = try await client.revokeFleetPush()
          return receipt.registered ? .unconfirmed(.notRevoked) : .confirmed(receipt)
        } catch {
          return .unconfirmed(classifyPushRevocationError(error))
        }
      }
      group.addTask {
        try? await Task.sleep(nanoseconds: 8_000_000_000)
        return .unconfirmed(.timeout)
      }
      defer { group.cancelAll() }
      return await group.next() ?? .unconfirmed(.timeout)
    }
  }

  // Called on launch, foreground, and after pairing changes. Reads the host's
  // real status before showing anything as enabled, and revokes a stale binding
  // left over from an earlier opt-in that is no longer stored.
  func refresh() async {
    await enqueue { await self.performRefresh() }
  }

  private func performRefresh() async {
    guard let connection = connections?.load() else {
      reconcilePendingRevocations(connection: nil)
      hostState = nil
      uploadedToken = nil
      uploadedConnection = nil
      state = .notPaired
      return
    }
    let epoch = lifecycleEpoch
    let credentials = credentialState()
    reconcilePendingRevocations(connection: connection)
    let connectionIdentity = identity(for: connection)
    // Retry a pending revocation directly even when the status read would say
    // unregistered; only the revoke receipt can resolve it. A temporarily
    // unavailable keychain never starts an automatic retry.
    var attemptedPendingRevocation = false
    if let pending = pendingRevocations.retryable(for: connectionIdentity,
                                                  credentials: credentials) {
      attemptedPendingRevocation = true
      // Settle the old identity's result before deciding whether the current
      // UI still belongs to this pairing.
      switch await attemptRevocation(connection: connection) {
      case .confirmed(let receipt):
        resolveConfirmedRevocation(identity: pending.identity, receipt: receipt)
      case .unconfirmed(let reason):
        noteUnconfirmedIfPending(identity: pending.identity, reason: reason)
        reconcilePendingRevocations(connection: connections?.load())
      }
      guard isCurrent(connection, epoch: epoch) else { return }
    }
    do {
      let status = try await client(for: connection).fleetPushStatus()
      guard isCurrent(connection, epoch: epoch) else { return }
      hostState = status
      if !status.enabled || !status.registered {
        clearUploadCache(for: connection)
      }
      guard status.enabled else {
        state = .hostDisabled(reason: status.reason)
        return
      }
      guard isOptedIn else {
        pendingToken = nil
        if status.registered && !attemptedPendingRevocation {
          do {
            let revoked = try await client(for: connection).revokeFleetPush()
            if revoked.registered {
              if isCurrent(connection, epoch: epoch) {
                recordPendingRevocation(identity: connectionIdentity, host: connection.relayHost,
                                        reason: .notRevoked)
                reconcilePendingRevocations(connection: connections?.load())
              } else {
                settleStaleRevocation(identity: connectionIdentity, host: connection.relayHost,
                                      reason: .notRevoked)
              }
            } else {
              resolveConfirmedRevocation(identity: connectionIdentity, receipt: revoked)
            }
            guard isCurrent(connection, epoch: epoch) else { return }
            hostState = revoked
          } catch {
            let reason = classifyPushRevocationError(error)
            guard isCurrent(connection, epoch: epoch) else {
              settleStaleRevocation(identity: connectionIdentity, host: connection.relayHost, reason: reason)
              return
            }
            recordPendingRevocation(identity: connectionIdentity, host: connection.relayHost, reason: reason)
            reconcilePendingRevocations(connection: connections?.load())
            guard isCurrent(connection, epoch: epoch) else { return }
            state = Self.failureState(error)
            return
          }
        }
        state = .disabled
        return
      }
      if uploadedConnection != connection {
        uploadedToken = nil
        uploadedConnection = nil
      }
      state = status.registered ? .registered : .awaitingToken
      await registerWithAPNsIfAuthorized()
      guard isCurrent(connection, epoch: epoch) else { return }
      schedulePendingUpload()
    } catch {
      guard isCurrent(connection, epoch: epoch) else { return }
      state = Self.failureState(error)
    }
  }

  func enable() async {
    await enqueue { await self.performEnable() }
  }

  private func performEnable() async {
    guard let connection = connections?.load() else { state = .notPaired; return }
    let epoch = lifecycleEpoch
    reconcilePendingRevocations(connection: connection)
    do {
      let status = try await client(for: connection).fleetPushStatus()
      guard isCurrent(connection, epoch: epoch) else { return }
      hostState = status
      guard status.enabled else { state = .hostDisabled(reason: status.reason); return }
    } catch {
      guard isCurrent(connection, epoch: epoch) else { return }
      state = Self.failureState(error)
      return
    }
    state = .requestingPermission
    do {
      let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
      guard isCurrent(connection, epoch: epoch) else { return }
      guard granted else { state = .denied; return }
    } catch {
      guard isCurrent(connection, epoch: epoch) else { return }
      state = .failed(code: "permission_request_failed")
      return
    }
    setOptedIn(true, for: connection)
    uploadedToken = nil
    uploadedConnection = nil
    state = .awaitingToken
    // Uploading still waits for the authenticated host route; proving a token
    // exists locally is not the same as the host accepting it.
    apnsRegistrationRequested = true
    UIApplication.shared.registerForRemoteNotifications()
    schedulePendingUpload()
  }

  func disable() async {
    await enqueue { await self.performDisable() }
  }

  private func performDisable() async {
    pendingToken = nil
    guard let connection = connections?.load() else {
      unregisterAPNsIfNeeded()
      setOptedIn(false, for: nil)
      state = .notPaired
      return
    }
    let epoch = lifecycleEpoch
    let connectionIdentity = identity(for: connection)
    reconcilePendingRevocations(connection: connection)
    guard isOptedIn || hostState?.registered == true else {
      state = .disabled
      return
    }
    do {
      let receipt = try await client(for: connection).revokeFleetPush()
      // Settle this pairing's result so a re-pair cannot silently drop it;
      // only then update the current pairing's UI.
      if !isCurrent(connection, epoch: epoch) {
        if receipt.registered {
          settleStaleRevocation(identity: connectionIdentity, host: connection.relayHost, reason: .notRevoked)
        } else {
          resolveConfirmedRevocation(identity: connectionIdentity, receipt: receipt)
        }
        return
      }
      if receipt.registered {
        recordPendingRevocation(identity: connectionIdentity, host: connection.relayHost, reason: .notRevoked)
        reconcilePendingRevocations(connection: connections?.load())
      } else {
        resolveConfirmedRevocation(identity: connectionIdentity, receipt: receipt)
      }
      guard isCurrent(connection, epoch: epoch) else { return }
      hostState = receipt
      unregisterAPNsIfNeeded()
      setOptedIn(false, for: nil)
      uploadedToken = nil
      uploadedConnection = nil
      pendingToken = nil
      state = receipt.enabled ? .disabled : .hostDisabled(reason: receipt.reason)
    } catch {
      let reason = classifyPushRevocationError(error)
      if !isCurrent(connection, epoch: epoch) {
        settleStaleRevocation(identity: connectionIdentity, host: connection.relayHost, reason: reason)
        return
      }
      // Keep the opt-in flag and binding state: revocation did not happen.
      state = Self.failureState(error)
    }
  }

  // A routing-only change keeps the same grant (and its pending retry intent);
  // a new grant must not resend an old revocation with the new credentials.
  func connectionChanged(_ change: G0Transport.FleetPushPairingChange) {
    lifecycleEpoch += 1
    hostState = nil
    uploadedToken = nil
    uploadedConnection = nil
    let connection = connections?.load()
    reconcileOptIn(connection: connection)
    var next = pendingRevocations
    if next.applyPairingChange(change, identity: connection.map { identity(for: $0) }) {
      persistPendingRevocations(next)
    }
    reconcilePendingRevocations(connection: connection)
    Task { await refresh() }
  }

  // Unpair clears the device credentials right after this call. Freeze the
  // active pairing target now so work queued behind another push operation can
  // never revoke a newly paired host with new credentials.
  func revokeBeforeUnpair() async -> G0Transport.FleetPushRevocationResult {
    let target = connections?.load()
    let capturedEpoch = lifecycleEpoch
    var mayBeBound = false
    if let target {
      let pendingRetry = pendingRevocations.retryable(for: identity(for: target),
                                                       credentials: credentialState())
      mayBeBound = isOptedIn || hostState?.registered == true || isRegistered || pendingRetry != nil
    }
    return await enqueue {
      await self.performRevokeBeforeUnpair(target: target, capturedEpoch: capturedEpoch, mayBeBound: mayBeBound)
    }
  }

  private func performRevokeBeforeUnpair(target: RemoteConnection?, capturedEpoch: Int,
                                         mayBeBound capturedMayBeBound: Bool) async -> G0Transport.FleetPushRevocationResult {
    var result: G0Transport.FleetPushRevocationResult = .notNeeded
    if let target {
      let targetIdentity = identity(for: target)
      let currentConnection = connections?.load()
      let startedSamePairing = currentConnection == target && capturedEpoch == lifecycleEpoch
      if !startedSamePairing {
        // The pairing changed while this request waited in the queue. Never use
        // new credentials for the old identity; a different current pairing (or
        // none) keeps the old binding as a manual reminder, while a repaired
        // same-identity pairing must not receive an automatic retry.
        let oldPending = pendingRevocations.entries.contains { $0.identity == targetIdentity }
        if capturedMayBeBound || oldPending {
          settleStaleRevocation(identity: targetIdentity, host: target.relayHost, reason: .missingCredentials)
          result = .unconfirmed(reason: G0Transport.FleetPushRevocationFailure.missingCredentials.rawValue)
        }
        return result
      }
      lifecycleEpoch += 1
      let epoch = lifecycleEpoch
      pendingToken = nil
      reconcilePendingRevocations(connection: target)
      let pendingRetry = pendingRevocations.retryable(for: targetIdentity,
                                                       credentials: credentialState())
      let pushMayBeBound = capturedMayBeBound || isOptedIn || hostState?.registered == true
        || isRegistered || pendingRetry != nil
      if pushMayBeBound {
        switch await attemptRevocation(connection: target) {
        case .confirmed(let receipt):
          resolveConfirmedRevocation(identity: targetIdentity, receipt: receipt)
          result = .confirmed
        case .unconfirmed(let reason):
          if isCurrent(target, epoch: epoch) {
            recordPendingRevocation(identity: targetIdentity, host: target.relayHost, reason: reason)
            reconcilePendingRevocations(connection: connections?.load())
          } else {
            settleStaleRevocation(identity: targetIdentity, host: target.relayHost, reason: reason)
          }
          result = .unconfirmed(reason: reason.rawValue)
        }
      }
      // A re-pair while the revoke was in flight must keep the new pairing's
      // push state; the old identity's outcome is settled above without
      // attaching an automatic retry to the repaired pairing.
      guard isCurrent(target, epoch: epoch) else { return result }
    } else {
      // No pairing at call time; leave any pairing that appeared while queued.
      guard capturedEpoch == lifecycleEpoch, connections?.load() == nil else { return result }
      reconcilePendingRevocations(connection: nil)
    }
    unregisterAPNsIfNeeded()
    setOptedIn(false, for: nil)
    uploadedToken = nil
    uploadedConnection = nil
    pendingToken = nil
    hostState = nil
    state = connections?.load() == nil ? .notPaired : .disabled
    return result
  }

  // Local-only acknowledgement after the user handled an old device on the
  // Mac. This never sends a host request and never claims server confirmation.
  func acknowledgeManualMacRevoke(identity: G0Transport.FleetPushRevocationIdentity) {
    var next = pendingRevocations
    guard next.acknowledgeManualMacRevoke(identity: identity) else { return }
    persistPendingRevocations(next)
  }

  func resetForUnpair() {
    lifecycleEpoch += 1
    setOptedIn(false, for: nil)
    uploadedToken = nil
    uploadedConnection = nil
    pendingToken = nil
    hostState = nil
    state = .notPaired
    // Local credentials are gone; an awaitingRetry record can no longer use
    // the old identity safely and must show the Mac-side revocation steps.
    reconcilePendingRevocations(connection: nil)
  }

  // APNs token callback. Empty or non-hex tokens are dropped rather than sent.
  func receivedToken(_ token: String) {
    guard pushEnabledForLaunch else { return }
    let normalized = token.lowercased()
    guard !normalized.isEmpty, normalized.count <= 512,
          normalized.allSatisfy({ $0.isHexDigit }) else { return }
    pendingToken = normalized
    schedulePendingUpload()
  }

  private func schedulePendingUpload() {
    guard !uploadQueued, pendingToken != nil, isOptedIn, connections?.load() != nil else { return }
    uploadQueued = true
    Task { @MainActor in
      await self.enqueue { await self.drainPendingUpload() }
      self.uploadQueued = false
      self.schedulePendingUpload()
    }
  }

  private func drainPendingUpload() async {
    while let token = pendingToken {
      pendingToken = nil
      guard isOptedIn, let connection = connections?.load() else { return }
      if uploadedToken == token, uploadedConnection == connection, hostState?.registered == true { continue }
      await upload(token: token, connection: connection)
    }
  }

  func receivedRegistrationFailure(_ error: Error) {
    guard isOptedIn else { return }
    let nsError = error as NSError
    let description = nsError.localizedDescription.lowercased()
    if nsError.code == 3000 || nsError.code == 3010 ||
        description.contains("aps-environment") || description.contains("entitlement") {
      state = .failed(code: "push_entitlement_missing")
    } else {
      state = .failed(code: "apns_registration_failed")
    }
  }

  private func upload(token: String, connection: RemoteConnection) async {
    let epoch = lifecycleEpoch
    guard connections?.load() == connection else { return }
    state = .registering
    do {
      let status = try await client(for: connection).registerFleetPushToken(token)
      guard epoch == lifecycleEpoch, connections?.load() == connection, isOptedIn else { return }
      hostState = status
      guard status.enabled else {
        clearUploadCache(for: connection)
        setOptedIn(false, for: nil)
        state = .hostDisabled(reason: status.reason)
        return
      }
      if status.registered {
        uploadedToken = token
        uploadedConnection = connection
        resolveReplacedByRegistration(identity: identity(for: connection), receipt: status)
        state = .registered
      } else {
        clearUploadCache(for: connection)
        state = .failed(code: "not_registered")
      }
    } catch {
      guard epoch == lifecycleEpoch, connections?.load() == connection else { return }
      state = Self.failureState(error)
    }
  }

  private func registerWithAPNsIfAuthorized() async {
    let settings = await UNUserNotificationCenter.current().notificationSettings()
    switch settings.authorizationStatus {
    case .authorized, .provisional, .ephemeral:
      apnsRegistrationRequested = true
      UIApplication.shared.registerForRemoteNotifications()
    case .denied:
      state = .denied
    case .notDetermined:
      state = .disabled
    @unknown default:
      state = .failed(code: "permission_unknown")
    }
  }

  private static func failureState(_ error: Error) -> State {
    if let host = error as? G0Transport.RunError, case let .host(code) = host {
      switch code {
      case "unknown_op", "unsupported_op":
        return .unsupported
      case "fleet_push_disabled":
        return .hostDisabled(reason: "disabled")
      case "device_not_authorized", "grant_expired", "grant_revoked":
        return .notPaired
      default:
        return .failed(code: code)
      }
    }
    return .failed(code: errorCode(error))
  }

  private static func errorCode(_ error: Error) -> String {
    if let host = error as? G0Transport.RunError, case let .host(code) = host { return code }
    if error is RemoteRunClient.ClientError { return "missing_credentials" }
    return "transport_failed"
  }
}
