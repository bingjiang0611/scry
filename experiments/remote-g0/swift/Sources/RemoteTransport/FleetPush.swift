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
