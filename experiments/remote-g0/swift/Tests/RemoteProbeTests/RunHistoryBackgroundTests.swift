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
