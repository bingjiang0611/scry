import Foundation
import XCTest
@testable import RemoteTransport

final class SubscriptionEventParityTests: XCTestCase {
  func testKnownEventTypesMatchHostOrchestrationEventList() throws {
    let file = URL(fileURLWithPath: #filePath)
    let root = file
      .deletingLastPathComponent() // RemoteProbeTests
      .deletingLastPathComponent() // Tests
      .deletingLastPathComponent() // swift
      .deletingLastPathComponent() // remote-g0
      .deletingLastPathComponent() // experiments
      .deletingLastPathComponent() // repository root
    let hostTypes = root.appendingPathComponent("src/host-runtime/orchestration/types.ts")
    let source = try String(contentsOf: hostTypes, encoding: .utf8)
    let start = try XCTUnwrap(source.range(of: "export const ORCHESTRATION_EVENT_TYPE_LIST"))
    let tail = source[start.upperBound...]
    let assignment = try XCTUnwrap(tail.range(of: "= ["))
    let values = tail[assignment.upperBound...]
    let end = try XCTUnwrap(values.range(of: "]"))
    let block = values[..<end.lowerBound]
    let regex = try NSRegularExpression(pattern: #"'([a-z_.]+)'"#)
    let text = String(block)
    let hostEventTypes = Set(regex.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { match -> String? in
      guard let range = Range(match.range(at: 1), in: text) else { return nil }
      return String(text[range])
    })
    XCTAssertFalse(hostEventTypes.isEmpty)
    XCTAssertEqual(
      G0Transport.SubscriptionReply.eventTypes,
      hostEventTypes,
      "Swift subscription eventTypes must match the host ORCHESTRATION_EVENT_TYPE_LIST"
    )
  }
}
