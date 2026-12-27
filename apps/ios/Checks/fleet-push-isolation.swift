import Foundation

// These stand-ins shadow the platform types in this command-line module.
// No production defaults, credentials, remote endpoints or APNs are linked.
private enum Effects {
  static var storage = 0
  static var keychain = 0
  static var apns = 0
  static var status = 0
  static var revokes = 0
  static var uploads = 0
}

final class UserDefaults {
  static let standard = UserDefaults()
  private var values: [String: Any] = [:]
  func data(forKey key: String) -> Data? { Effects.storage += 1; return values[key] as? Data }
  func bool(forKey key: String) -> Bool { Effects.storage += 1; return values[key] as? Bool ?? false }
  func set(_ value: Any?, forKey key: String) { Effects.storage += 1; values[key] = value }
  func removeObject(forKey key: String) { Effects.storage += 1; values[key] = nil }
}

struct RemoteKeychain {
  enum Item { case deviceKey, grantedCert }
  func load(_ item: Item) throws -> Data? { Effects.keychain += 1; return Data([1]) }
}

struct RemoteRunClient {
  enum ClientError: Error { case missingCredentials }
  let connection: RemoteConnection
  let keychain: RemoteKeychain
  func fleetPushStatus() async throws -> G0Transport.FleetPushRegistrationState {
    Effects.status += 1
    return .init(enabled: true, registered: true)
  }
  func revokeFleetPush() async throws -> G0Transport.FleetPushRegistrationState {
    Effects.revokes += 1
    return .init(enabled: true, registered: false)
  }
  func registerFleetPushToken(_ token: String) async throws -> G0Transport.FleetPushRegistrationState {
    Effects.uploads += 1
    return .init(enabled: true, registered: true)
  }
}

public struct G0ProbeIdentity {}
public enum G0Transport {
  public struct RelayEndpoint {}
  enum RunError: Error { case host(code: String) }
  enum ProbeError: Error { case unexpectedReply }
  enum RelaySession { static let protocolVersion = 1 }
  enum Lane { case control }
  static func exchangeRelay(endpoint: RelayEndpoint, mode: String, identity: G0ProbeIdentity, request: Data,
                            responseLimit: Int, lane: Lane, wrapTarget: Bool) async throws -> Data {
    fatalError("unexpected relay access")
  }
}

@MainActor protocol UIApplicationDelegate {}
protocol UNUserNotificationCenterDelegate {}
struct UIApplication {
  typealias LaunchOptionsKey = String
  static let shared = UIApplication()
  func registerForRemoteNotifications() { Effects.apns += 1 }
  func unregisterForRemoteNotifications() { Effects.apns += 1 }
}
struct UNNotification {}
enum NotificationOption { case banner, sound, alert }
typealias UNNotificationPresentationOptions = Set<NotificationOption>
final class UNUserNotificationCenter {
  enum Authorization { case authorized, provisional, ephemeral, denied, notDetermined }
  var delegate: UNUserNotificationCenterDelegate?
  static func current() -> UNUserNotificationCenter { Effects.apns += 1; return .init() }
  var authorizationStatus: Authorization { .authorized }
  func notificationSettings() async -> UNUserNotificationCenter { self }
  func requestAuthorization(options: UNNotificationPresentationOptions) async throws -> Bool { true }
}

@main struct PushIsolationChecks {
  @MainActor static func main() async {
    let args = CommandLine.arguments
    let offline = args[1] == "isolated"
    let optedIn = args.contains("--opted-in")
    let descriptor = RemoteConnection(relayHost: "unit.invalid", relayPort: 443, relayTLS: "system",
                                      hostId: "host-a", anchorPEM: "fixture", deviceId: "device-b")
    RemoteConnectionStore().save(descriptor)
    if optedIn {
      let record = G0Transport.FleetPushOptInRecord(identity: .init(hostId: descriptor.hostId,
                                                                   deviceId: descriptor.deviceId))
      UserDefaults.standard.set(true, forKey: "com.scry.remote.pushEnabled")
      UserDefaults.standard.set(record.encodedData(), forKey: "com.scry.remote.pushEnabledIdentity")
    }
    Effects.storage = 0
    let push = PushRegistrationController.shared
    let delegate = PushAppDelegate()
    _ = delegate.application(.shared, didFinishLaunchingWithOptions: nil)
    await push.refresh()
    if offline {
      print("  startup storage=\(Effects.storage) keychain=\(Effects.keychain) apns=\(Effects.apns) status=\(Effects.status) revokes=\(Effects.revokes)")
      _ = push.isOptedIn
      await push.enable()
      push.receivedToken("aabb")
      push.receivedRegistrationFailure(RemoteRunClient.ClientError.missingCredentials)
      await push.disable()
      _ = await push.revokeBeforeUnpair()
      push.resetForUnpair()
      push.connectionChanged(.routingOnly)
      await push.refresh()
    }
    let passed: Bool
    if offline {
      passed = [Effects.storage, Effects.keychain, Effects.apns, Effects.status, Effects.revokes, Effects.uploads]
        .allSatisfy { $0 == 0 } && !push.isRegistered && push.hostState == nil
    } else {
      passed = Effects.storage > 0 && Effects.keychain > 0 && Effects.status == 1 &&
        Effects.revokes == (optedIn ? 0 : 1) && push.isRegistered == optedIn
    }
    print("\(passed ? "PASS" : "FAIL") \(args.dropFirst()) storage=\(Effects.storage) keychain=\(Effects.keychain)",
          "apns=\(Effects.apns) status=\(Effects.status) revokes=\(Effects.revokes) uploads=\(Effects.uploads)")
    exit(passed ? 0 : 1)
  }
}
