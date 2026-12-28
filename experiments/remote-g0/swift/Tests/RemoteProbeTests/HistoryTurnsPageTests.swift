import XCTest
@testable import RemoteTransport

final class HistoryTurnsPageTests: XCTestCase {
  private func page(offset: Int = 0, total: Int = 1, source: String = "indexed_archive",
                    completeness: String = "partial") -> G0Transport.RunHistoryTurnsPage {
    .init(turns: [.init(userText: "real question", items: [.init(kind: "output", text: "real answer")])],
          offset: offset, totalTurns: total, hasOlder: offset > 0,
          snapshot: "source-version", source: source, completeness: completeness)
  }

  func testOlderOnlyRangeIsPartialEvenWhenItReachesZero() throws {
    XCTAssertNoThrow(try page(total: 5).validate())
    XCTAssertThrowsError(try page(total: 5, completeness: "complete").validate())
  }

  func testLiveOnlyMemoryIsNotCompleteHistory() throws {
    XCTAssertNoThrow(try page(source: "active_memory").validate())
    XCTAssertThrowsError(try page(source: "active_memory", completeness: "complete").validate())
    XCTAssertNoThrow(try page(completeness: "complete").validate())
  }

  // The host stamps the page with its signed source-version token:
  // `<archive>:<transcript>:<0|1>:<active>:<native>:<signature>` = 294 chars.
  // A 256-byte bound rejected every real session-scope page, so the device could
  // only ever paint the 2-turn preview and never the recent window.
  func testRealSignedSourceVersionTokenIsAccepted() throws {
    let hex = String(repeating: "a", count: 64)
    let token = [hex, hex, "0", hex, hex, String(repeating: "b", count: 32)].joined(separator: ":")
    XCTAssertEqual(token.count, 294)
    let stamped = G0Transport.RunHistoryTurnsPage(turns: [.init(userText: "real question",
      items: [.init(kind: "output", text: "real answer")])], offset: 0, totalTurns: 1, hasOlder: false,
      snapshot: token, source: "pi_native", completeness: "complete")
    XCTAssertNoThrow(try stamped.validate())
    XCTAssertThrowsError(try G0Transport.RunHistoryTurnsPage(turns: stamped.turns, offset: 0, totalTurns: 1,
      hasOlder: false, snapshot: String(repeating: "a", count: 1_024), source: "pi_native",
      completeness: "complete").validate())
  }

  // G6: a discarded turn is marked on the wire, not deleted, so the host's offsets keep counting it. The
  // device paints only the kept turns, and a host that predates the field still decodes.
  func testDiscardedTurnKeepsItsSlotAndIsNotShown() throws {
    let page = G0Transport.RunHistoryTurnsPage(
      turns: [.init(userText: "kept", items: [.init(kind: "output", text: "a")]),
              .init(userText: "gone", items: [.init(kind: "output", text: "b")], discardedAt: 50)],
      offset: 0, totalTurns: 2, hasOlder: false, snapshot: "source-version",
      source: "indexed_archive", completeness: "complete")
    XCTAssertNoThrow(try page.validate())
    XCTAssertEqual(page.turns.count, 2)
    XCTAssertEqual(page.visibleTurns.map(\.userText), ["kept"])
    XCTAssertThrowsError(try G0Transport.RunHistoryTurnsPage(
      turns: [.init(userText: "gone", items: [], discardedAt: -1)], offset: 0, totalTurns: 1,
      hasOlder: false, snapshot: "source-version", source: "indexed_archive",
      completeness: "complete").validate())
  }

  func testAHostThatPredatesTheDiscardFieldStillDecodes() throws {
    // Exactly what an older host sends: no `discardedAt` key anywhere.
    let json = #"{"turns":[{"userText":"real question","items":[{"kind":"output","text":"real answer"}]}],"# +
      #""offset":0,"totalTurns":1,"hasOlder":false,"snapshot":"source-version","source":"indexed_archive","# +
      #""completeness":"complete"}"#
    let decoded = try JSONDecoder().decode(G0Transport.RunHistoryTurnsPage.self, from: Data(json.utf8))
    XCTAssertEqual(decoded.visibleTurns.count, 1)
    XCTAssertNil(decoded.turns[0].discardedAt)
  }

  // The host emits `rotom_native` for a Rotom session's native transcript and
  // keeps `pi_native` for Pi. A page carries the source and background summary
  // together, so refusing either makes the whole history unreadable.
  func testRotomNativePageWithRotomBackgroundValidates() throws {
    let json = #"{"turns":[{"userText":"real question","items":[{"kind":"output","text":"real answer"}]}],"# +
      #""offset":0,"totalTurns":1,"hasOlder":false,"snapshot":"source-version","source":"rotom_native","# +
      #""completeness":"complete","background":{"source":"rotom","state":"working","count":1,"tasks":[{"name":"worker","kind":"subagent"}],"truncated":false}}"#
    let page = try JSONDecoder().decode(G0Transport.RunHistoryTurnsPage.self, from: Data(json.utf8))
    XCTAssertEqual(page.source, "rotom_native")
    XCTAssertEqual(page.background?.source, "rotom")
    XCTAssertNoThrow(try page.validated(before: nil, limit: 3, expectedSnapshot: nil))
  }

  func testEveryHostHistorySourceIsAccepted() throws {
    let sources = ["active_memory", "indexed_archive", "index_rebuild", "monolithic", "claude_transcript", "pi_native", "rotom_native"]
    for source in sources {
      let completeness = source == "active_memory" ? "partial" : "complete"
      XCTAssertNoThrow(try page(source: source, completeness: completeness).validate(), source)
    }
  }

  func testInvalidBoundsAndProvenanceFailClosed() throws {
    XCTAssertThrowsError(try page(offset: -1).validate())
    XCTAssertThrowsError(try page(total: 0).validate())
    XCTAssertThrowsError(try page(offset: Int.max, total: Int.max).validate())
    XCTAssertThrowsError(try page(source: "unavailable").validate())
    XCTAssertThrowsError(try page(completeness: "unknown").validate())
  }
}
