import Observation
import UIKit
import UserNotifications
import RemoteTransport

// UIKit delivers the APNs device token only to the application delegate. The
// app has no other delegate, so this one forwards the token to the observable
// controller without retaining any token in defaults or logs.
final class PushAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
  static var onToken: ((String) -> Void)?
  static var onFailure: ((Error) -> Void)?

  func application(_ application: UIApplication, didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
    UNUserNotificationCenter.current().delegate = self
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
  private(set) var busy = false

  @ObservationIgnored private let defaults: UserDefaults
  @ObservationIgnored private let keychain: RemoteKeychain
  @ObservationIgnored private let connections: RemoteConnectionStore
  @ObservationIgnored private let optInKey = "com.scry.remote.pushEnabled"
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

  init(defaults: UserDefaults = .standard, keychain: RemoteKeychain = RemoteKeychain(),
       connections: RemoteConnectionStore = RemoteConnectionStore()) {
    self.defaults = defaults
    self.keychain = keychain
    self.connections = connections
    state = connections.load() == nil ? .notPaired : .disabled
  }

  var isOptedIn: Bool { defaults.bool(forKey: optInKey) }
  var isRegistered: Bool { state == .registered }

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

  // Called on launch, foreground, and after pairing changes. Reads the host's
  // real status before showing anything as enabled, and revokes a stale binding
  // left over from an earlier opt-in that is no longer stored.
  func refresh() async {
    await enqueue { await self.performRefresh() }
  }

  private func performRefresh() async {
    guard let connection = connections.load() else {
      hostState = nil
      uploadedToken = nil
      uploadedConnection = nil
      state = .notPaired
      return
    }
    do {
      let status = try await client(for: connection).fleetPushStatus()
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
        if status.registered {
          do {
            let revoked = try await client(for: connection).revokeFleetPush()
            hostState = revoked
          } catch {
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
      schedulePendingUpload()
    } catch {
      state = Self.failureState(error)
    }
  }

  func enable() async {
    await enqueue { await self.performEnable() }
  }

  private func performEnable() async {
    guard let connection = connections.load() else { state = .notPaired; return }
    do {
      let status = try await client(for: connection).fleetPushStatus()
      hostState = status
      guard status.enabled else { state = .hostDisabled(reason: status.reason); return }
    } catch {
      state = Self.failureState(error)
      return
    }
    state = .requestingPermission
    do {
      let granted = try await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])
      guard granted else { state = .denied; return }
    } catch {
      state = .failed(code: "permission_request_failed")
      return
    }
    defaults.set(true, forKey: optInKey)
    uploadedToken = nil
    uploadedConnection = nil
    state = .awaitingToken
    // Uploading still waits for the authenticated host route; proving a token
    // exists locally is not the same as the host accepting it.
    UIApplication.shared.registerForRemoteNotifications()
    schedulePendingUpload()
  }

  func disable() async {
    await enqueue { await self.performDisable() }
  }

  private func performDisable() async {
    pendingToken = nil
    guard let connection = connections.load() else {
      defaults.set(false, forKey: optInKey)
      state = .notPaired
      return
    }
    guard isOptedIn || hostState?.registered == true else {
      state = .disabled
      return
    }
    do {
      let status = try await client(for: connection).revokeFleetPush()
      hostState = status
      defaults.set(false, forKey: optInKey)
      uploadedToken = nil
      uploadedConnection = nil
      pendingToken = nil
      UIApplication.shared.unregisterForRemoteNotifications()
      state = status.enabled ? .disabled : .hostDisabled(reason: status.reason)
    } catch {
      // Keep the opt-in flag and binding state: revocation did not happen.
      state = Self.failureState(error)
    }
  }

  func connectionChanged() {
    lifecycleEpoch += 1
    hostState = nil
    uploadedToken = nil
    uploadedConnection = nil
    Task { await refresh() }
  }

  // Unpair clears the device credentials right after this call. Revocation is
  // idempotent and bounded so an unreachable host cannot trap local unpair;
  // callers must not report a failed revoke as confirmed.
  @discardableResult
  func revokeBeforeUnpair() async -> Bool {
    await enqueue { await self.performRevokeBeforeUnpair() }
  }

  private func performRevokeBeforeUnpair() async -> Bool {
    lifecycleEpoch += 1
    pendingToken = nil
    var revoked = false
    if let connection = connections.load() {
      let client = client(for: connection)
      revoked = await withTaskGroup(of: Bool.self) { group in
        group.addTask {
          do {
            let status = try await client.revokeFleetPush()
            return !status.enabled || !status.registered
          } catch { return false }
        }
        group.addTask {
          try? await Task.sleep(nanoseconds: 8_000_000_000)
          return false
        }
        defer { group.cancelAll() }
        return await group.next() ?? false
      }
    }
    defaults.set(false, forKey: optInKey)
    uploadedToken = nil
    uploadedConnection = nil
    pendingToken = nil
    hostState = nil
    UIApplication.shared.unregisterForRemoteNotifications()
    state = connections.load() == nil ? .notPaired : .disabled
    return revoked
  }

  func resetForUnpair() {
    lifecycleEpoch += 1
    defaults.set(false, forKey: optInKey)
    uploadedToken = nil
    uploadedConnection = nil
    pendingToken = nil
    hostState = nil
    state = .notPaired
  }

  // APNs token callback. Empty or non-hex tokens are dropped rather than sent.
  func receivedToken(_ token: String) {
    let normalized = token.lowercased()
    guard !normalized.isEmpty, normalized.count <= 512,
          normalized.allSatisfy({ $0.isHexDigit }) else { return }
    pendingToken = normalized
    schedulePendingUpload()
  }

  private func schedulePendingUpload() {
    guard !uploadQueued, pendingToken != nil, isOptedIn, connections.load() != nil else { return }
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
      guard isOptedIn, let connection = connections.load() else { return }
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
    guard connections.load() == connection else { return }
    state = .registering
    do {
      let status = try await client(for: connection).registerFleetPushToken(token)
      guard epoch == lifecycleEpoch, connections.load() == connection, isOptedIn else { return }
      hostState = status
      guard status.enabled else {
        clearUploadCache(for: connection)
        defaults.set(false, forKey: optInKey)
        state = .hostDisabled(reason: status.reason)
        return
      }
      if status.registered {
        uploadedToken = token
        uploadedConnection = connection
        state = .registered
      } else {
        clearUploadCache(for: connection)
        state = .failed(code: "not_registered")
      }
    } catch {
      guard epoch == lifecycleEpoch, connections.load() == connection else { return }
      state = Self.failureState(error)
    }
  }

  private func registerWithAPNsIfAuthorized() async {
    let settings = await UNUserNotificationCenter.current().notificationSettings()
    switch settings.authorizationStatus {
    case .authorized, .provisional, .ephemeral:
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
