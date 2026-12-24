import XCTest
@testable import RemoteTransport

final class FleetCronTests: XCTestCase {
  func testAcceptsFiveFieldHostCronSyntaxAndNormalizesWhitespace() {
    XCTAssertEqual(
      G0Transport.validateFleetCron("  */15  9 * jan-mar MON-FRI  "),
      .valid(normalized: "*/15 9 * jan-mar MON-FRI")
    )
    for expression in [
      "0 9 * * *",
      "0 9 * * 7",
      "0 9 1 * *",
      "0 9 * JAN-MAR MON-FRI",
      "0 9 * jan-mar/2 mon-fri/2",
      "0 9 1-31/2 * 1,2,3",
      "0 9 * * 5-7",
      "0 9 * * 0",
      "0 9 31 2 *",
      "0 9 * * SUN-SAT"
    ] {
      guard case .valid = G0Transport.validateFleetCron(expression) else {
        XCTFail("expected valid cron: \(expression)")
        continue
      }
    }
  }

  func testRejectsSixFieldsUnsupportedShorthandAndInvalidNames() {
    for expression in [
      "",
      "   ",
      "* * * *",
      "* * * * * *",
      "@daily",
      "0 0 9 * * *",
      "0 9 ? * *",
      "0 9 L * *",
      "0 9 * * 5W",
      "0 9 * * 1#2",
      "0 9 * * MONDAY",
      "0 9 * * mon/2"
    ] {
      guard case .invalid = G0Transport.validateFleetCron(expression) else {
        XCTFail("expected invalid cron: \(expression)")
        continue
      }
    }
    XCTAssertEqual(G0Transport.validateFleetCron("* * * * * *"), .invalid(.fieldCount))
    XCTAssertEqual(G0Transport.validateFleetCron("0 9 * * MON/2"), .invalid(.stepRequiresRange))
  }

  func testRejectsOutOfRangeDescendingRangesAndBadSteps() {
    for expression in [
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * 32 * *",
      "* * * 0 *",
      "* * * 13 *",
      "* * * * 8",
      "5-2 * * * *",
      "0 9 * * FRI-MON",
      "0 9 * DEC-JAN *",
      "*/0 * * * *",
      "5/15 * * * *",
      "1,,2 * * * *",
      "1-2-3 * * * *",
      "0 9 * * 1+2"
    ] {
      guard case .invalid = G0Transport.validateFleetCron(expression) else {
        XCTFail("expected invalid cron: \(expression)")
        continue
      }
    }
    XCTAssertEqual(G0Transport.validateFleetCron(String(repeating: "1", count: 129)), .invalid(.tooLong))
  }
}
