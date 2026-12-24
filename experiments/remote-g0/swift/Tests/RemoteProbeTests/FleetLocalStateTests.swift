import XCTest
@testable import RemoteTransport

private struct FleetPendingFixture: Equatable {
  let clientRequestId: String
  let op: String
}

final class FleetLocalStateTests: XCTestCase {
  func testInFlightWritesAreScopedAndLateReplyOnlySettlesItsOwnScope() {
    var state = FleetScopedWrites<FleetPendingFixture>()
    let writeA = FleetPendingFixture(clientRequestId: "a-1", op: "schedule.create")
    let writeB = FleetPendingFixture(clientRequestId: "b-1", op: "schedule.run")

    state.activate("A")
    XCTAssertTrue(state.start(writeA, in: "A"))
    XCTAssertTrue(state.isActiveBlocked)
    XCTAssertFalse(state.start(FleetPendingFixture(clientRequestId: "a-2", op: "schedule.delete"), in: "A"))

    // Switching hosts keeps A's in-flight write but does not block B.
    state.activate("B")
    XCTAssertFalse(state.isActiveBlocked)
    XCTAssertNil(state.activeInFlight)
    XCTAssertEqual(state.inFlight(for: "A"), writeA)
    XCTAssertTrue(state.start(writeB, in: "B"))
    XCTAssertEqual(state.activeInFlight, writeB)

    // A's late success settles only A; B's write remains in flight.
    XCTAssertTrue(state.settle(writeA, in: "A", as: .succeeded))
    XCTAssertNil(state.inFlight(for: "A"))
    XCTAssertEqual(state.activeInFlight, writeB)
    XCTAssertTrue(state.isBlocked(for: "B"))

    state.activate("A")
    XCTAssertFalse(state.isActiveBlocked)
    XCTAssertNil(state.activeInFlight)
  }

  func testUnknownWriteSurvivesScopeSwitchAndRetriesOnlyWithSameRequestOnRequest() {
    var state = FleetScopedWrites<FleetPendingFixture>()
    let writeA = FleetPendingFixture(clientRequestId: "a-unknown", op: "schedule.update")
    let writeB = FleetPendingFixture(clientRequestId: "b-unknown", op: "notification.read")

    state.activate("A")
    XCTAssertTrue(state.start(writeA, in: "A"))
    XCTAssertTrue(state.settle(writeA, in: "A", as: .unknown))
    XCTAssertNil(state.activeInFlight)
    XCTAssertEqual(state.activeUnresolved, writeA)
    XCTAssertTrue(state.isActiveBlocked)

    // B stays writable while A retains the exact unresolved request identity.
    state.activate("B")
    XCTAssertFalse(state.isActiveBlocked)
    XCTAssertTrue(state.start(writeB, in: "B"))
    XCTAssertTrue(state.settle(writeB, in: "B", as: .unknown))
    XCTAssertEqual(state.unresolved(for: "B"), writeB)

    // Returning to A neither loses the pending write nor replays it.
    state.activate("A")
    XCTAssertEqual(state.activeUnresolved, writeA)
    XCTAssertEqual(state.activeUnresolved?.clientRequestId, "a-unknown")
    XCTAssertNil(state.activeInFlight)
    XCTAssertTrue(state.isActiveBlocked)

    // Only an explicit retry of the same request may start again.
    let differentRequest = FleetPendingFixture(clientRequestId: "a-new", op: "schedule.update")
    XCTAssertFalse(state.retry(differentRequest, in: "A"))
    XCTAssertNil(state.inFlight(for: "A"))
    XCTAssertEqual(state.unresolved(for: "A"), writeA)
    XCTAssertTrue(state.retry(writeA, in: "A"))
    XCTAssertEqual(state.inFlight(for: "A"), writeA)
    XCTAssertEqual(state.unresolved(for: "A"), writeA)

    // An unknown retry keeps the original request; a definite answer clears it.
    XCTAssertTrue(state.settle(writeA, in: "A", as: .unknown))
    XCTAssertEqual(state.unresolved(for: "A"), writeA)
    XCTAssertNil(state.inFlight(for: "A"))
    XCTAssertTrue(state.retry(writeA, in: "A"))
    XCTAssertTrue(state.settle(writeA, in: "A", as: .failed))
    XCTAssertNil(state.unresolved(for: "A"))
    XCTAssertNil(state.inFlight(for: "A"))
    XCTAssertFalse(state.isActiveBlocked)
  }

  func testStaleOrCrossScopeSettlementChangesNothing() {
    var state = FleetScopedWrites<FleetPendingFixture>()
    let writeA = FleetPendingFixture(clientRequestId: "a-1", op: "schedule.create")
    let writeB = FleetPendingFixture(clientRequestId: "b-1", op: "schedule.create")

    state.activate("A")
    XCTAssertTrue(state.start(writeA, in: "A"))
    state.activate("B")
    XCTAssertTrue(state.start(writeB, in: "B"))

    // A late reply for a different request, or on the wrong scope, cannot clear B.
    XCTAssertFalse(state.settle(FleetPendingFixture(clientRequestId: "a-old", op: "schedule.create"), in: "A", as: .succeeded))
    XCTAssertEqual(state.inFlight(for: "A"), writeA)
    XCTAssertFalse(state.settle(writeA, in: "B", as: .unknown))
    XCTAssertEqual(state.inFlight(for: "B"), writeB)
    XCTAssertNil(state.unresolved(for: "B"))
    XCTAssertEqual(state.inFlight(for: "A"), writeA)
  }

  func testPagingGateBlocksMoreWhileRefreshingOrLoading() {
    let ready = FleetPagingGate(hasLoadedValue: true, hasCursor: true, isRefreshing: false, isLoadingMore: false)
    XCTAssertTrue(ready.canStartMore)
    XCTAssertFalse(FleetPagingGate(hasLoadedValue: true, hasCursor: true,
                                   isRefreshing: true, isLoadingMore: false).canStartMore)
    XCTAssertFalse(FleetPagingGate(hasLoadedValue: true, hasCursor: true,
                                   isRefreshing: false, isLoadingMore: true).canStartMore)
    XCTAssertFalse(FleetPagingGate(hasLoadedValue: false, hasCursor: true,
                                   isRefreshing: false, isLoadingMore: false).canStartMore)
    XCTAssertFalse(FleetPagingGate(hasLoadedValue: true, hasCursor: false,
                                   isRefreshing: false, isLoadingMore: false).canStartMore)
  }

  func testReadGenerationRejectsOutOfOrderAndInvalidatedReplies() {
    var generation = FleetReadGeneration()
    let first = generation.begin()
    let second = generation.begin()
    XCTAssertFalse(generation.accepts(first))
    XCTAssertTrue(generation.accepts(second))
    generation.invalidate()
    XCTAssertFalse(generation.accepts(second))
    let third = generation.begin()
    XCTAssertTrue(generation.accepts(third))
  }

  func testScheduleMutationPlanAvoidsDoubleDecrementAndReloadsUnknownRows() {
    let replaced = FleetScheduleMutationPlan.make(created: false, existedInPage: true, matchesFilter: true)
    XCTAssertEqual(replaced.change, .replace)
    XCTAssertEqual(replaced.totalDelta, 0)
    let removed = FleetScheduleMutationPlan.make(created: false, existedInPage: true, matchesFilter: false)
    XCTAssertEqual(removed.change, .remove)
    XCTAssertEqual(removed.totalDelta, -1)
    let inserted = FleetScheduleMutationPlan.make(created: true, existedInPage: false, matchesFilter: true)
    XCTAssertEqual(inserted.change, .insert)
    XCTAssertEqual(inserted.totalDelta, 1)
    let ignored = FleetScheduleMutationPlan.make(created: true, existedInPage: false, matchesFilter: false)
    XCTAssertEqual(ignored.change, .ignore)
    XCTAssertEqual(ignored.totalDelta, 0)
    // A second view of the removed row is absent from the page: reload, no second -1.
    let unknown = FleetScheduleMutationPlan.make(created: false, existedInPage: false, matchesFilter: false)
    XCTAssertEqual(unknown.change, .reload)
    XCTAssertEqual(unknown.totalDelta, 0)
  }

  func testNotificationTotalRuleHandlesUnreadOnlyAndUnknownIDs() {
    XCTAssertEqual(FleetFilteredTotalRule.afterNotificationRead(
      current: 5, newlyRead: 2, unreadOnly: true, hasUnknownIDs: false), 3)
    XCTAssertEqual(FleetFilteredTotalRule.afterNotificationRead(
      current: 5, newlyRead: 2, unreadOnly: false, hasUnknownIDs: false), 5)
    XCTAssertEqual(FleetFilteredTotalRule.afterNotificationRead(
      current: 1, newlyRead: 2, unreadOnly: true, hasUnknownIDs: false), 0)
    XCTAssertNil(FleetFilteredTotalRule.afterNotificationRead(
      current: 5, newlyRead: 1, unreadOnly: true, hasUnknownIDs: true))
  }

  func testScheduleWritePlanReloadsIdleFailedInFlightAndFilterChangedLists() {
    let idle = FleetScheduleMutationPlan.make(listState: .idle, loadedFilterMatches: true,
                                              created: false, existedInPage: true, matchesFilter: true)
    XCTAssertEqual(idle.change, .reload)
    let loading = FleetScheduleMutationPlan.make(listState: .loading, loadedFilterMatches: true,
                                                 created: true, existedInPage: false, matchesFilter: true)
    XCTAssertEqual(loading.change, .reload)
    let failed = FleetScheduleMutationPlan.make(listState: .failed, loadedFilterMatches: true,
                                                created: false, existedInPage: true, matchesFilter: true)
    XCTAssertEqual(failed.change, .reload)
    let unsupported = FleetScheduleMutationPlan.make(listState: .unsupported, loadedFilterMatches: true,
                                                     created: false, existedInPage: true, matchesFilter: true)
    XCTAssertEqual(unsupported.change, .ignore)
    let changedFilter = FleetScheduleMutationPlan.make(listState: .loaded, loadedFilterMatches: false,
                                                       created: false, existedInPage: true, matchesFilter: true)
    XCTAssertEqual(changedFilter.change, .reload)
    XCTAssertEqual(changedFilter.totalDelta, 0)
    let loaded = FleetScheduleMutationPlan.make(listState: .loaded, loadedFilterMatches: true,
                                                created: true, existedInPage: false, matchesFilter: true)
    XCTAssertEqual(loaded.change, .insert)
    XCTAssertEqual(loaded.totalDelta, 1)
  }

  func testScheduleRemovalReloadReflectsListStateAndFilterMatch() {
    XCTAssertTrue(FleetScheduleMutationPlan.removalNeedsReload(listState: .idle, loadedFilterMatches: true))
    XCTAssertTrue(FleetScheduleMutationPlan.removalNeedsReload(listState: .loading, loadedFilterMatches: true))
    XCTAssertTrue(FleetScheduleMutationPlan.removalNeedsReload(listState: .failed, loadedFilterMatches: true))
    XCTAssertTrue(FleetScheduleMutationPlan.removalNeedsReload(listState: .loaded, loadedFilterMatches: false))
    XCTAssertFalse(FleetScheduleMutationPlan.removalNeedsReload(listState: .loaded, loadedFilterMatches: true))
    XCTAssertFalse(FleetScheduleMutationPlan.removalNeedsReload(listState: .unsupported, loadedFilterMatches: true))
  }

  func testOlderSessionPagesRetainOnlyForContiguousBaseExtension() {
    let older = [FleetSessionPageAnchor(itemId: "s:10", seq: 10), FleetSessionPageAnchor(itemId: "s:20", seq: 20)]
    let previousBase = [FleetSessionPageAnchor(itemId: "s:30", seq: 30), FleetSessionPageAnchor(itemId: "s:40", seq: 40)]

    // Identical or extended base keeps already-read older pages.
    XCTAssertTrue(FleetSessionOlderRetention.canRetainOlder(
      older: older, previousBase: previousBase, refreshedBase: previousBase))
    XCTAssertTrue(FleetSessionOlderRetention.canRetainOlder(
      older: older, previousBase: previousBase, refreshedBase: previousBase + [FleetSessionPageAnchor(itemId: "s:50", seq: 50)]))

    // A shifted, shortened or overlapping base must not be spliced with stale pages.
    XCTAssertFalse(FleetSessionOlderRetention.canRetainOlder(
      older: older, previousBase: previousBase, refreshedBase: [FleetSessionPageAnchor(itemId: "s:40", seq: 40), FleetSessionPageAnchor(itemId: "s:50", seq: 50)]))
    XCTAssertFalse(FleetSessionOlderRetention.canRetainOlder(
      older: older, previousBase: previousBase, refreshedBase: [FleetSessionPageAnchor(itemId: "s:30", seq: 30)]))
    XCTAssertFalse(FleetSessionOlderRetention.canRetainOlder(
      older: older + [FleetSessionPageAnchor(itemId: "s:30", seq: 30)], previousBase: previousBase, refreshedBase: previousBase))
    XCTAssertFalse(FleetSessionOlderRetention.canRetainOlder(
      older: [FleetSessionPageAnchor(itemId: "s:20", seq: 20), FleetSessionPageAnchor(itemId: "s:25", seq: 30)],
      previousBase: previousBase,
      refreshedBase: previousBase))
    XCTAssertFalse(FleetSessionOlderRetention.canRetainOlder(
      older: [], previousBase: previousBase, refreshedBase: previousBase))
  }
}
