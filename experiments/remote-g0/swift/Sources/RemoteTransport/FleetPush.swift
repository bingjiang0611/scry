import Foundation

extension G0Transport {
  public struct FleetPushRegistrationState: Codable, Equatable, Sendable {
    public let enabled: Bool
    public let registered: Bool
    public let reason: String?
    public init(enabled: Bool, registered: Bool, reason: String? = nil) {
      self.enabled = enabled
      self.registered = registered
      self.reason = reason
    }
  }

  struct FleetPushStatusRequest: Encodable {
    let op = "fleetPush"
    let method = "status"
  }

  struct FleetPushRegisterRequest: Encodable {
    let op = "fleetPush"
    let method = "register"
    let token: String
    let platform = "ios"
  }

  struct FleetPushRevokeRequest: Encodable {
    let op = "fleetPush"
    let method = "revoke"
  }

  struct FleetPushResponse: Decodable {
    let fleetPush: FleetPushRegistrationState?
    let error: String?
    let hostProtocol: Int?
  }

  static func decodeFleetPush(_ bytes: Data) throws -> FleetPushRegistrationState {
    let response = try JSONDecoder().decode(FleetPushResponse.self, from: bytes)
    if let error = response.error {
      if error == "protocol_mismatch", let version = response.hostProtocol {
        throw RunError.host(code: version > RelaySession.protocolVersion ? "protocol_upgrade_client" : "protocol_upgrade_host")
      }
      throw RunError.host(code: error)
    }
    guard let state = response.fleetPush else { throw ProbeError.unexpectedReply }
    return state
  }

  static func exchangeFleetPush(endpoint: RelayEndpoint, identity: G0ProbeIdentity, request: Data) async throws -> FleetPushRegistrationState {
    // Push registration belongs to the paired Mac gateway, never to a selected
    // execution target. The authenticated control lane still reaches the same
    // verified peer certificate the host re-authorizes on every request.
    let reply = try await exchangeRelay(endpoint: endpoint, mode: "run", identity: identity, request: request,
                                        responseLimit: 64 * 1_024, lane: .control, wrapTarget: false)
    return try decodeFleetPush(reply)
  }

  public static func relayFleetPushStatus(endpoint: RelayEndpoint, identity: G0ProbeIdentity) async throws -> FleetPushRegistrationState {
    let request = try JSONEncoder().encode(FleetPushStatusRequest())
    return try await exchangeFleetPush(endpoint: endpoint, identity: identity, request: request)
  }

  public static func relayFleetPushRegister(endpoint: RelayEndpoint, identity: G0ProbeIdentity, token: String) async throws -> FleetPushRegistrationState {
    let request = try JSONEncoder().encode(FleetPushRegisterRequest(token: token))
    return try await exchangeFleetPush(endpoint: endpoint, identity: identity, request: request)
  }

  public static func relayFleetPushRevoke(endpoint: RelayEndpoint, identity: G0ProbeIdentity) async throws -> FleetPushRegistrationState {
    let request = try JSONEncoder().encode(FleetPushRevokeRequest())
    return try await exchangeFleetPush(endpoint: endpoint, identity: identity, request: request)
  }
}

extension G0Transport {
  // Non-secret bookkeeping for a push unbind that was attempted but not yet
  // confirmed by the host. It intentionally carries only public pairing
  // identity/routing metadata, never device keys, certificates or APNs tokens.
  public struct FleetPushRevocationIdentity: Codable, Equatable, Hashable, Sendable {
    public let hostId: String
    public let deviceId: String

    public init(hostId: String, deviceId: String) {
      self.hostId = hostId
      self.deviceId = deviceId
    }
  }

  // Push opt-in belongs to one paired host/device identity. Persisting the
  // identity prevents a new pairing from inheriting the previous host's opt-in.
  public struct FleetPushOptInRecord: Codable, Equatable, Sendable {
    public let identity: FleetPushRevocationIdentity
    // Host name only exists so a replaced pairing can show the Mac-side
    // reminder for the host that may still hold the old binding.
    public let host: String?

    public init(identity: FleetPushRevocationIdentity, host: String? = nil) {
      self.identity = identity
      self.host = host.map { String($0.prefix(253)) }
    }

    public func isActive(for current: FleetPushRevocationIdentity?) -> Bool {
      current == identity
    }

    public static func decoded(from data: Data?) -> FleetPushOptInRecord? {
      guard let data else { return nil }
      return try? JSONDecoder().decode(FleetPushOptInRecord.self, from: data)
    }

    public func encodedData() -> Data? {
      try? JSONEncoder().encode(self)
    }
  }

  // Keychain reads distinguish removed credentials from a temporarily
  // unavailable keychain: only explicit absence may drop an automatic retry.
  public enum FleetPushCredentialState: Equatable, Sendable {
    case present
    case absent
    case unavailable
  }

  // How a pairing update relates to the existing grant. Routing-only keeps the
  // same grant (and its retry intent); a new grant replaces it even when the
  // host/device identity strings are identical.
  public enum FleetPushPairingChange: Equatable, Sendable {
    case routingOnly
    case newGrant
  }

  // Bounded reason codes persisted with an unconfirmed revocation. Unknown
  // host errors collapse to one code so preferences never store arbitrary text.
  public enum FleetPushRevocationFailure: String, Codable, Equatable, Sendable {
    case timeout
    case transportFailed = "transport_failed"
    case missingCredentials = "missing_credentials"
    case unsupportedHost = "unsupported_host"
    case pushDisabled = "push_disabled"
    case authorizationRejected = "authorization_rejected"
    case protocolMismatch = "protocol_mismatch"
    case notRevoked = "not_revoked"
    case hostRejected = "host_rejected"
    case legacyOptIn = "legacy_opt_in"

    public static func classify(_ error: Error) -> FleetPushRevocationFailure {
      if let host = error as? G0Transport.RunError, case let .host(code) = host {
        switch code {
        case "unknown_op", "unsupported_op": return .unsupportedHost
        case "fleet_push_disabled": return .pushDisabled
        case "device_not_authorized", "grant_expired", "grant_revoked": return .authorizationRejected
        case "protocol_upgrade_client", "protocol_upgrade_host": return .protocolMismatch
        default: return .hostRejected
        }
      }
      return .transportFailed
    }
  }

  public struct FleetPushPendingRevocation: Codable, Equatable, Sendable {
    public enum Phase: String, Codable, Equatable, Sendable {
      case awaitingRetry
      case manualMacRevoke
    }

    public let identity: FleetPushRevocationIdentity
    public let host: String
    public let phase: Phase
    public let reason: String?

    public init(identity: FleetPushRevocationIdentity, host: String, phase: Phase, reason: String? = nil) {
      self.identity = identity
      self.host = String(host.prefix(253))
      self.phase = phase
      self.reason = reason.map { String($0.prefix(64)) }
    }

    public func markingManual() -> FleetPushPendingRevocation {
      phase == .manualMacRevoke
        ? self
        : FleetPushPendingRevocation(identity: identity, host: host, phase: .manualMacRevoke, reason: reason)
    }
  }

  public struct FleetPushPendingRevocations: Codable, Equatable, Sendable {
    public private(set) var entries: [FleetPushPendingRevocation]

    public init(_ entries: [FleetPushPendingRevocation] = []) {
      self.entries = entries
    }

    public var isEmpty: Bool { entries.isEmpty }

    public mutating func recordUnconfirmed(identity: FleetPushRevocationIdentity, host: String,
                                           reason: FleetPushRevocationFailure) {
      let entry = FleetPushPendingRevocation(identity: identity, host: host, phase: .awaitingRetry,
                                             reason: reason.rawValue)
      if let index = entries.firstIndex(where: { $0.identity == identity }) {
        entries[index] = entry
      } else {
        entries.append(entry)
      }
    }

    public mutating func resolve(identity: FleetPushRevocationIdentity) {
      entries.removeAll { $0.identity == identity }
    }

    // The old binding may still exist on the Mac, but it can no longer be
    // revoked automatically. Keep one Mac-side reminder per identity; an
    // existing entry wins so a later reason never rewrites it.
    @discardableResult
    public mutating func recordManualMacRevoke(identity: FleetPushRevocationIdentity, host: String,
                                               reason: FleetPushRevocationFailure) -> Bool {
      guard !entries.contains(where: { $0.identity == identity }) else { return false }
      entries.append(FleetPushPendingRevocation(identity: identity, host: host, phase: .manualMacRevoke,
                                                reason: reason.rawValue))
      return true
    }

    // A revocation result that settled after the pairing lifecycle changed. A
    // current pairing that now owns the same identity must not receive an
    // automatic retry or a reminder to revoke itself; any other current pairing
    // (or none) keeps the old identity as a Mac-side reminder.
    @discardableResult
    public mutating func recordStaleUnconfirmed(identity: FleetPushRevocationIdentity, host: String,
                                                reason: FleetPushRevocationFailure,
                                                current: FleetPushRevocationIdentity?) -> Bool {
      guard current != identity else { return false }
      return recordManualMacRevoke(identity: identity, host: host, reason: reason)
    }

    // A repaired pairing now owns this identity. An automatic retry recorded
    // for an earlier pairing with the same identity must not run against the
    // new credentials, and the current device must not be shown as a reminder.
    @discardableResult
    public mutating func discardRetry(identity: FleetPushRevocationIdentity) -> Bool {
      let before = entries.count
      entries.removeAll { $0.phase == .awaitingRetry && $0.identity == identity }
      return entries.count != before
    }

    // Only a new grant discards an old automatic retry for the identity.
    // Routing-only updates keep the same grant and its pending retry intent.
    @discardableResult
    public mutating func applyPairingChange(_ change: FleetPushPairingChange,
                                            identity: FleetPushRevocationIdentity?) -> Bool {
      guard change == .newGrant, let identity else { return false }
      return discardRetry(identity: identity)
    }

    // A pre-identity opt-in cannot be trusted to belong to a new pairing. Keep
    // the old fact as a possibly-bound revocation record instead of enabling
    // push or dropping it; an existing pending entry for the identity wins.
    @discardableResult
    public mutating func migrateLegacyOptIn(identity: FleetPushRevocationIdentity, host: String) -> Bool {
      guard !entries.contains(where: { $0.identity == identity }) else { return false }
      recordUnconfirmed(identity: identity, host: host, reason: .legacyOptIn)
      return true
    }

    // The user confirmed they revoked this old device on the Mac. Remove only
    // that manual reminder locally; no host request is sent and no server proof
    // is claimed.
    @discardableResult
    public mutating func acknowledgeManualMacRevoke(identity: FleetPushRevocationIdentity) -> Bool {
      let before = entries.count
      entries.removeAll { $0.identity == identity && $0.phase == .manualMacRevoke }
      return entries.count != before
    }

    // A late error may update an existing pending identity but must not
    // resurrect a record already resolved by a newer receipt/registration or
    // overwrite a manual classification.
    @discardableResult
    public mutating func noteUnconfirmedIfPending(identity: FleetPushRevocationIdentity,
                                                  reason: FleetPushRevocationFailure) -> Bool {
      guard let index = entries.firstIndex(where: { $0.identity == identity }) else { return false }
      let existing = entries[index]
      entries[index] = FleetPushPendingRevocation(identity: existing.identity, host: existing.host,
                                                  phase: existing.phase, reason: reason.rawValue)
      return true
    }

    // Only a revoke receipt that explicitly says the binding is unregistered
    // confirms removal. A status read is never a receipt: host status can report
    // unregistered because of an environment/bundle mismatch while an old binding
    // still exists.
    @discardableResult
    public mutating func resolveConfirmedRevocation(identity: FleetPushRevocationIdentity,
                                                    receipt: FleetPushRegistrationState) -> Bool {
      guard receipt.registered == false else { return false }
      resolve(identity: identity)
      return true
    }

    // An explicit successful re-registration of the same identity replaces the
    // old binding, so the pending revocation no longer applies.
    @discardableResult
    public mutating func resolveReplacedByRegistration(identity: FleetPushRevocationIdentity,
                                                       receipt: FleetPushRegistrationState) -> Bool {
      guard receipt.enabled, receipt.registered else { return false }
      resolve(identity: identity)
      return true
    }

    // Retry only with the exact old pair identity while its credentials are
    // readable. A new pairing, another host, or a temporarily unavailable
    // keychain must never start a revocation request.
    public func retryable(for identity: FleetPushRevocationIdentity,
                          credentials: FleetPushCredentialState) -> FleetPushPendingRevocation? {
      guard credentials == .present else { return nil }
      return entries.first { $0.phase == .awaitingRetry && $0.identity == identity }
    }

    // Any pending retry whose current paired identity differs can no longer be
    // retried safely, and explicitly removed credentials end the retry intent.
    // A temporarily unavailable keychain keeps the retry intent untouched.
    public mutating func reconcile(current: FleetPushRevocationIdentity?,
                                   credentials: FleetPushCredentialState) {
      for index in entries.indices where entries[index].phase == .awaitingRetry {
        guard let current, entries[index].identity == current, credentials != .absent else {
          entries[index] = entries[index].markingManual()
          continue
        }
      }
    }

    public static func decoded(from data: Data?) -> FleetPushPendingRevocations {
      guard let data else { return FleetPushPendingRevocations() }
      return (try? JSONDecoder().decode(FleetPushPendingRevocations.self, from: data)) ?? FleetPushPendingRevocations()
    }

    public func encodedData() -> Data? {
      try? JSONEncoder().encode(self)
    }
  }

  public enum FleetPushRevocationResult: Equatable, Sendable {
    case notNeeded
    case confirmed
    case unconfirmed(reason: String)
  }
}
