import Foundation

extension G0Transport {
  // What the caller can tell apart from a Fleet exchange: a host reply code, a
  // reply that could not be read, or a transport failure whose outcome is
  // unknown. ProbeError/RunError stay internal to this package.
  public enum FleetRelayError: Error, Equatable, Sendable {
    case host(code: String)
    case invalidReply
    case transport(String)
  }

  // Fleet requests travel on the same authenticated run lane as the rest of the
  // phone's reads and writes. The host owns the shared FleetRequest/FleetResult
  // contract (src/shared/fleet.ts): the phone sends the request object verbatim
  // under `request` and reads `{ fleet: ... }` or `{ error }` back. Writes are
  // never replayed by the transport: a lost reply is an unknown outcome the
  // caller must reconcile, not a request to resend.
  public static func relayFleet(endpoint: RelayEndpoint, identity: G0ProbeIdentity,
                                request: Data, write: Bool = false) async throws -> Data {
    do {
      let body = try fleetRequestEnvelope(request)
      let response = try await exchangeRelay(endpoint: endpoint, mode: "run", identity: identity,
                                             request: body, lane: write ? .control : .bulk,
                                             replayable: !write)
      return try decodeFleetResponse(response, expectedTarget: endpoint.executionTarget)
    } catch let error as RunError {
      switch error {
      case let .host(code): throw FleetRelayError.host(code: code)
      }
    } catch let error as ProbeError {
      switch error {
      case .disconnected: throw FleetRelayError.transport(String(describing: error))
      case .unexpectedReply, .invalidArguments, .invalidFrame, .oversized:
        throw FleetRelayError.invalidReply
      }
    } catch is CancellationError {
      throw CancellationError()
    } catch {
      throw FleetRelayError.transport(String(describing: error))
    }
  }

  static func fleetRequestEnvelope(_ request: Data) throws -> Data {
    guard request.count >= 2, request.first == UInt8(ascii: "{"), request.last == UInt8(ascii: "}"),
          request.count <= 1_000_000 else { throw ProbeError.invalidArguments }
    return Data("{\"op\":\"fleet\",\"request\":".utf8) + request + Data("}".utf8)
  }

  // Mirrors decodeRun's error and target rules so a Fleet reply cannot succeed
  // against a host protocol mismatch or another execution target.
  static func decodeFleetResponse(_ bytes: Data, expectedTarget: ExecutionTargetBinding? = nil) throws -> Data {
    // Malformed envelopes are an unreadable reply, not a transport failure.
    guard let parsed = try? JSONSerialization.jsonObject(with: bytes),
          let object = parsed as? [String: Any] else {
      throw ProbeError.unexpectedReply
    }
    if let error = object["error"] as? String {
      if error == "protocol_mismatch", let version = object["hostProtocol"] as? Int {
        throw RunError.host(code: version > RelaySession.protocolVersion ? "protocol_upgrade_client" : "protocol_upgrade_host")
      }
      throw RunError.host(code: error)
    }
    // JSONSerialization.data(withJSONObject:) raises an Objective-C exception for
    // fragment top-level values, so both envelopes must be objects first.
    if let expectedTarget {
      guard let targetObject = object["executionTarget"] as? [String: Any],
            let targetData = try? JSONSerialization.data(withJSONObject: targetObject),
            let target = try? JSONDecoder().decode(ExecutionTargetBinding.self, from: targetData),
            target == expectedTarget else { throw ProbeError.unexpectedReply }
    }
    // Every FleetResult in src/shared/fleet.ts is an object; arrays, scalars and
    // null are not valid results.
    guard let fleet = object["fleet"] as? [String: Any] else { throw ProbeError.unexpectedReply }
    return try JSONSerialization.data(withJSONObject: fleet, options: [.sortedKeys])
  }
}
