import Foundation
import XCTest
@testable import RemoteTransport

final class FleetPushWireTests: XCTestCase {
  func testFleetPushResponseDecodesRegistrationState() throws {
    let state = try G0Transport.decodeFleetPush(Data(#"{"fleetPush":{"enabled":true,"registered":true}}"#.utf8))
    XCTAssertEqual(state, G0Transport.FleetPushRegistrationState(enabled: true, registered: true))
    let disabled = try G0Transport.decodeFleetPush(Data(#"{"fleetPush":{"enabled":false,"registered":false,"reason":"not_configured"}}"#.utf8))
    XCTAssertEqual(disabled.enabled, false)
    XCTAssertEqual(disabled.registered, false)
    XCTAssertEqual(disabled.reason, "not_configured")
  }

  func testFleetPushErrorsStayExplicit() {
    XCTAssertThrowsError(try G0Transport.decodeFleetPush(Data(#"{"error":"fleet_push_disabled"}"#.utf8))) { error in
      XCTAssertEqual(error as? G0Transport.RunError, .host(code: "fleet_push_disabled"))
    }
    XCTAssertThrowsError(try G0Transport.decodeFleetPush(Data(#"{"error":"protocol_mismatch","hostProtocol":4}"#.utf8))) { error in
      XCTAssertEqual(error as? G0Transport.RunError, .host(code: "protocol_upgrade_client"))
    }
    XCTAssertThrowsError(try G0Transport.decodeFleetPush(Data(#"{"fleetPush":null}"#.utf8)))
  }

  func testFleetPushRequestsEncodeOnlyNarrowFields() throws {
    let register = try JSONSerialization.jsonObject(with: JSONEncoder().encode(G0Transport.FleetPushRegisterRequest(token: "ab"))) as? [String: Any]
    XCTAssertEqual(register?["op"] as? String, "fleetPush")
    XCTAssertEqual(register?["method"] as? String, "register")
    XCTAssertEqual(register?["token"] as? String, "ab")
    XCTAssertEqual(register?["platform"] as? String, "ios")
    XCTAssertEqual(register?.keys.count, 4)
    let status = try JSONSerialization.jsonObject(with: JSONEncoder().encode(G0Transport.FleetPushStatusRequest())) as? [String: Any]
    XCTAssertEqual(status?["method"] as? String, "status")
    XCTAssertEqual(status?.keys.count, 2)
    let revoke = try JSONSerialization.jsonObject(with: JSONEncoder().encode(G0Transport.FleetPushRevokeRequest())) as? [String: Any]
    XCTAssertEqual(revoke?["method"] as? String, "revoke")
    XCTAssertEqual(revoke?.keys.count, 2)
  }
}
