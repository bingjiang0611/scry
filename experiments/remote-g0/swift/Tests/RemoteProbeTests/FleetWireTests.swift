import XCTest
import Foundation
@testable import RemoteTransport

// The phone sends the shared FleetRequest verbatim under `request` and reads the
// host's `{ fleet: FleetResult }`. These tests pin that envelope and the error
// rules without a network or host.
final class FleetWireTests: XCTestCase {
  func testEnvelopeWrapsFleetRequestVerbatim() throws {
    let request = Data(#"{"op":"schedule.run","scheduleId":"s1","clientRequestId":"r1"}"#.utf8)
    let body = try G0Transport.fleetRequestEnvelope(request)
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
    XCTAssertEqual(object["op"] as? String, "fleet")
    let inner = try XCTUnwrap(object["request"] as? [String: Any])
    XCTAssertEqual(inner["op"] as? String, "schedule.run")
    XCTAssertEqual(inner["scheduleId"] as? String, "s1")
    XCTAssertEqual(inner["clientRequestId"] as? String, "r1")
  }

  func testEnvelopeRejectsNonObjectRequest() {
    XCTAssertThrowsError(try G0Transport.fleetRequestEnvelope(Data("[]".utf8)))
    XCTAssertThrowsError(try G0Transport.fleetRequestEnvelope(Data("no".utf8)))
  }

  func testDecodeExtractsFleetResult() throws {
    let response = Data(#"{"fleet":{"deleted":true,"scheduleId":"s1"},"executionTarget":null}"#.utf8)
    let decoded = try G0Transport.decodeFleetResponse(response)
    let object = try XCTUnwrap(JSONSerialization.jsonObject(with: decoded) as? [String: Any])
    XCTAssertEqual(object["deleted"] as? Bool, true)
    XCTAssertEqual(object["scheduleId"] as? String, "s1")
  }

  func testHostErrorIsPreserved() {
    let response = Data(#"{"error":"unknown_op"}"#.utf8)
    XCTAssertThrowsError(try G0Transport.decodeFleetResponse(response)) { error in
      XCTAssertEqual(error as? G0Transport.RunError, .host(code: "unknown_op"))
    }
  }

  func testProtocolMismatchPointsAtTheOlderSide() {
    let response = Data(#"{"error":"protocol_mismatch","hostProtocol":99}"#.utf8)
    XCTAssertThrowsError(try G0Transport.decodeFleetResponse(response)) { error in
      XCTAssertEqual(error as? G0Transport.RunError, .host(code: "protocol_upgrade_client"))
    }
  }

  func testMissingFleetResultIsUnexpectedReply() {
    XCTAssertThrowsError(try G0Transport.decodeFleetResponse(Data(#"{"fleet":null}"#.utf8)))
    XCTAssertThrowsError(try G0Transport.decodeFleetResponse(Data(#"{}"#.utf8)))
  }

  func testWrongExecutionTargetIsRejected() throws {
    let target = G0Transport.ExecutionTargetBinding(id: "mac2", binding: "binding-a")
    let response = Data(#"{"fleet":{},"executionTarget":{"id":"mac3","binding":"binding-a"}}"#.utf8)
    XCTAssertThrowsError(try G0Transport.decodeFleetResponse(response, expectedTarget: target))
    let matching = Data(#"{"fleet":{"machines":[]},"executionTarget":{"id":"mac2","binding":"binding-a"}}"#.utf8)
    XCTAssertNoThrow(try G0Transport.decodeFleetResponse(matching, expectedTarget: target))
  }

  func testMalformedEnvelopeIsUnexpectedReply() {
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data()))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data("{".utf8)))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data("not json".utf8)))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data("[]".utf8)))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data("null".utf8)))
  }

  func testNonObjectFleetResultIsUnexpectedReply() {
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":[]}"#.utf8)))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":["deleted"]}"#.utf8)))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":"deleted"}"#.utf8)))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":1}"#.utf8)))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":true}"#.utf8)))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":null}"#.utf8)))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{}"#.utf8)))
  }

  func testNonObjectExecutionTargetIsUnexpectedReply() {
    let target = G0Transport.ExecutionTargetBinding(id: "mac2", binding: "binding-a")
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":{},"executionTarget":[]}"#.utf8), expectedTarget: target))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":{},"executionTarget":"mac2"}"#.utf8), expectedTarget: target))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":{},"executionTarget":1}"#.utf8), expectedTarget: target))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":{},"executionTarget":true}"#.utf8), expectedTarget: target))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":{},"executionTarget":null}"#.utf8), expectedTarget: target))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":{}}"#.utf8), expectedTarget: target))
    assertUnexpectedReply(try G0Transport.decodeFleetResponse(Data(#"{"fleet":{},"executionTarget":{}}"#.utf8), expectedTarget: target))
  }

  func testHostErrorTakesPriorityOverMalformedFields() {
    let target = G0Transport.ExecutionTargetBinding(id: "mac2", binding: "binding-a")
    let error = Data(#"{"error":"unknown_op","fleet":[],"executionTarget":null}"#.utf8)
    XCTAssertThrowsError(try G0Transport.decodeFleetResponse(error, expectedTarget: target)) { thrown in
      XCTAssertEqual(thrown as? G0Transport.RunError, .host(code: "unknown_op"))
    }
    let mismatch = Data(#"{"error":"protocol_mismatch","hostProtocol":99,"fleet":[]}"#.utf8)
    XCTAssertThrowsError(try G0Transport.decodeFleetResponse(mismatch, expectedTarget: target)) { thrown in
      XCTAssertEqual(thrown as? G0Transport.RunError, .host(code: "protocol_upgrade_client"))
    }
  }

  private func assertUnexpectedReply(_ body: @autoclosure () throws -> Data,
                                     file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertThrowsError(try body(), file: file, line: line) { error in
      guard let probe = error as? ProbeError, case .unexpectedReply = probe else {
        XCTFail("expected ProbeError.unexpectedReply, got \(error)", file: file, line: line)
        return
      }
    }
  }
}
