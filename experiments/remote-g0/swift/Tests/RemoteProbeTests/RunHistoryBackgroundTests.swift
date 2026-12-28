import XCTest
import RemoteTransport

final class RunHistoryBackgroundTests: XCTestCase {
  func testDecodesAndValidatesBackground() throws {
    let json = """
    {"turns":[],"offset":0,"totalTurns":0,"hasOlder":false,"snapshot":"s","source":"indexed_archive","completeness":"complete","background":{"source":"pi","state":"working","count":2,"tasks":[{"name":"worker","kind":"subagent"}],"truncated":false}}
    """
    let page = try JSONDecoder().decode(G0Transport.RunHistoryTurnsPage.self, from: Data(json.utf8))
    XCTAssertEqual(page.background?.count, 2)
    XCTAssertEqual(page.background?.tasks.first?.name, "worker")
    try page.validate()
  }

  func testDecodesRotomBackgroundAndRejectsUnknownProviders() throws {
    let json = """
    {"turns":[],"offset":0,"totalTurns":0,"hasOlder":false,"snapshot":"s","source":"rotom_native","completeness":"complete","background":{"source":"rotom","state":"waiting","count":1,"tasks":[{"name":"worker","kind":"command"}],"truncated":false}}
    """
    let page = try JSONDecoder().decode(G0Transport.RunHistoryTurnsPage.self, from: Data(json.utf8))
    XCTAssertEqual(page.background?.source, "rotom")
    XCTAssertNoThrow(try page.validate())
    let unknown = G0Transport.RunHistoryTurnsPage(
      turns: [], offset: 0, totalTurns: 0, hasOlder: false, snapshot: "s",
      source: "indexed_archive", completeness: "complete",
      background: G0Transport.RunHistoryBackground(
        source: "claude", state: "working", count: 1, tasks: [], truncated: false
      )
    )
    XCTAssertThrowsError(try unknown.validate())
  }

  // The iOS history loader fetches background separately when the first page
  // has none; the host serves it for every provider that reports background
  // work, so Rotom must take the same fallback as Pi.
  func testBackgroundFallbackCoversPiAndRotomOnly() {
    XCTAssertTrue(G0Transport.RunHistoryBackground.supports(providerId: "pi"))
    XCTAssertTrue(G0Transport.RunHistoryBackground.supports(providerId: "rotom"))
    for providerId in ["claude", "codex", "qoder", "opencode", "antigravity"] {
      XCTAssertFalse(G0Transport.RunHistoryBackground.supports(providerId: providerId), providerId)
    }
  }

  func testRejectsOutOfRangeBackground() {
    let page = G0Transport.RunHistoryTurnsPage(
      turns: [], offset: 0, totalTurns: 0, hasOlder: false, snapshot: "s",
      source: "indexed_archive", completeness: "complete",
      background: G0Transport.RunHistoryBackground(
        source: "pi", state: "working", count: 33, tasks: [], truncated: false
      )
    )
    XCTAssertThrowsError(try page.validate())
  }
}
