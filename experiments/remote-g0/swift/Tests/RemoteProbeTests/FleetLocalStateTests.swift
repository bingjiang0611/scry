import XCTest
@testable import RemoteTransport

private struct FleetPendingFixture: Equatable {
  let clientRequestId: String
  let op: String
}

private struct FleetTestReadError: Error {}

private actor FleetReadTaskGate {
  private var released = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func wait() async {
    if released { return }
    await withCheckedContinuation { continuation in
      if released { continuation.resume() } else { waiters.append(continuation) }
    }
  }

  func release() {
    released = true
    let pending = waiters
    waiters = []
    for continuation in pending { continuation.resume() }
  }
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

  func testReleaseWithoutRetryClearsOnlyExactActiveScopeRequestAndNeverReplays() {
    var state = FleetScopedWrites<FleetPendingFixture>()
    let writeA = FleetPendingFixture(clientRequestId: "a-unknown", op: "schedule.create")
    let writeB = FleetPendingFixture(clientRequestId: "b-unknown", op: "schedule.run")
    let otherA = FleetPendingFixture(clientRequestId: "a-other", op: "schedule.create")

    state.activate("A")
    XCTAssertTrue(state.start(writeA, in: "A"))
    XCTAssertTrue(state.settle(writeA, in: "A", as: .unknown))
    state.activate("B")
    XCTAssertTrue(state.start(writeB, in: "B"))
    XCTAssertTrue(state.settle(writeB, in: "B", as: .unknown))

    // While B is active, releasing A's request for the host the user left is refused.
    XCTAssertFalse(state.release(writeA, in: "A"))
    XCTAssertEqual(state.unresolved(for: "A"), writeA)

    // A different request identity in the active scope cannot release B's unknown write.
    XCTAssertFalse(state.release(otherA, in: "B"))
    XCTAssertEqual(state.unresolved(for: "B"), writeB)

    state.activate("A")
    XCTAssertFalse(state.release(otherA, in: "A"))
    XCTAssertEqual(state.unresolved(for: "A"), writeA)

    // Only the exact request identity in the active scope is released.
    XCTAssertTrue(state.release(writeA, in: "A"))
    XCTAssertNil(state.unresolved(for: "A"))
    XCTAssertNil(state.inFlight(for: "A"))
    XCTAssertFalse(state.isActiveBlocked)
    // The other host's unknown write is untouched.
    XCTAssertEqual(state.unresolved(for: "B"), writeB)
    // Releasing never replays: retry has nothing to resend, and a late reply
    // cannot resurrect the released request.
    XCTAssertFalse(state.retry(writeA, in: "A"))
    XCTAssertFalse(state.settle(writeA, in: "A", as: .succeeded))
    XCTAssertNil(state.unresolved(for: "A"))
    XCTAssertNil(state.inFlight(for: "A"))
  }

  func testReleaseRefusesWhileRetryIsInFlight() {
    var state = FleetScopedWrites<FleetPendingFixture>()
    let write = FleetPendingFixture(clientRequestId: "a-unknown", op: "schedule.update")
    state.activate("A")
    XCTAssertTrue(state.start(write, in: "A"))
    XCTAssertTrue(state.settle(write, in: "A", as: .unknown))
    XCTAssertTrue(state.retry(write, in: "A"))
    XCTAssertFalse(state.release(write, in: "A"))
    XCTAssertEqual(state.inFlight(for: "A"), write)
    XCTAssertEqual(state.unresolved(for: "A"), write)
  }

  func testUnpairResetClearsEveryScopeWriteAndLateRepliesCannotResurrect() {
    var state = FleetScopedWrites<FleetPendingFixture>()
    let inFlightA = FleetPendingFixture(clientRequestId: "a-flight", op: "schedule.run")
    let unknownA = FleetPendingFixture(clientRequestId: "a-unknown", op: "schedule.update")
    let unknownB = FleetPendingFixture(clientRequestId: "b-unknown", op: "notification.read")

    state.activate("A")
    XCTAssertTrue(state.start(unknownA, in: "A"))
    XCTAssertTrue(state.settle(unknownA, in: "A", as: .unknown))
    state.activate("B")
    XCTAssertTrue(state.start(unknownB, in: "B"))
    XCTAssertTrue(state.settle(unknownB, in: "B", as: .unknown))

    // Switching hosts keeps every host's pending write; it never resets them.
    let generationBeforeSwitch = state.generation
    state.activate("A")
    XCTAssertEqual(state.generation, generationBeforeSwitch)
    XCTAssertEqual(state.unresolved(for: "A"), unknownA)
    XCTAssertEqual(state.unresolved(for: "B"), unknownB)

    // A successful unpair drops all pending writes and advances the generation.
    let generation = state.generation
    state.resetForUnpair()
    XCTAssertGreaterThan(state.generation, generation)
    XCTAssertNil(state.activeUnresolved)
    XCTAssertFalse(state.isActiveBlocked)
    XCTAssertNil(state.unresolved(for: "A"))
    XCTAssertNil(state.unresolved(for: "B"))
    XCTAssertNil(state.inFlight(for: "A"))
    XCTAssertFalse(state.release(unknownA, in: "A"))

    // Late replies from before the unpair cannot settle or resurrect anything.
    XCTAssertFalse(state.settle(unknownA, in: "A", as: .succeeded))
    XCTAssertFalse(state.settle(unknownB, in: "B", as: .unknown))
    XCTAssertNil(state.unresolved(for: "A"))
    XCTAssertNil(state.unresolved(for: "B"))
    XCTAssertNil(state.inFlight(for: "A"))
    XCTAssertFalse(state.retry(unknownA, in: "A"))

    // A later pairing starts clean in the same scope id.
    state.activate("A")
    XCTAssertFalse(state.isActiveBlocked)
    XCTAssertTrue(state.start(inFlightA, in: "A"))
    XCTAssertTrue(state.settle(inFlightA, in: "A", as: .succeeded))
    XCTAssertNil(state.inFlight(for: "A"))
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

  func testUnreadAuthorityLaterFailureDoesNotSuppressEarlierSuccess() {
    var authority = FleetUnreadAuthority()
    authority.activate(scopeID: "A")
    let list = authority.begin(scopeID: "A")!
    let badge = authority.begin(scopeID: "A")!

    // The badge starts later and fails; a failed read never applies, so the
    // earlier list success still becomes the authoritative snapshot.
    XCTAssertTrue(authority.acceptsFailure(badge))
    XCTAssertTrue(authority.apply(list, unread: 4))
    XCTAssertEqual(authority.unread, 4)
    XCTAssertTrue(authority.isConfirmed)

    // A later successful read replaces the snapshot, and the older badge reply
    // still cannot land afterwards.
    let next = authority.begin(scopeID: "A")!
    XCTAssertTrue(authority.apply(next, unread: 1))
    XCTAssertEqual(authority.unread, 1)
    XCTAssertFalse(authority.apply(badge, unread: 9))
    XCTAssertEqual(authority.unread, 1)
  }

  func testUnreadAuthorityNewerSuccessReplacesOlderAndRejectsLateOlderReply() {
    var ordered = FleetUnreadAuthority()
    ordered.activate(scopeID: "A")
    let olderList = ordered.begin(scopeID: "A")!
    let newerBadge = ordered.begin(scopeID: "A")!

    // Successes in request order replace each other.
    XCTAssertTrue(ordered.apply(olderList, unread: 5))
    XCTAssertTrue(ordered.apply(newerBadge, unread: 2))
    XCTAssertEqual(ordered.unread, 2)
    XCTAssertTrue(ordered.isConfirmed)

    // A newer success arriving first cannot be overwritten by an older reply,
    // and a stale failure from that older request is ignored too.
    var outOfOrder = FleetUnreadAuthority()
    outOfOrder.activate(scopeID: "A")
    let older = outOfOrder.begin(scopeID: "A")!
    let newer = outOfOrder.begin(scopeID: "A")!
    XCTAssertTrue(outOfOrder.apply(newer, unread: 3))
    XCTAssertFalse(outOfOrder.apply(older, unread: 7))
    XCTAssertFalse(outOfOrder.acceptsFailure(older))
    XCTAssertEqual(outOfOrder.unread, 3)
    XCTAssertTrue(outOfOrder.isConfirmed)
  }

  func testUnreadAuthorityIsolatesScopeSwitchesAndStaleRequests() {
    var authority = FleetUnreadAuthority()
    authority.activate(scopeID: "A")
    let oldA = authority.begin(scopeID: "A")!
    XCTAssertTrue(authority.apply(oldA, unread: 6))

    // Switching hosts drops the previous count and rejects its replies.
    authority.activate(scopeID: "B")
    XCTAssertEqual(authority.unread, 0)
    XCTAssertFalse(authority.isConfirmed)
    XCTAssertNil(authority.begin(scopeID: "A"))
    XCTAssertNil(authority.begin(scopeID: nil))
    let b = authority.begin(scopeID: "B")!

    // Returning to A does not let a request from before the switch land.
    authority.activate(scopeID: "A")
    XCTAssertFalse(authority.apply(oldA, unread: 9))
    XCTAssertFalse(authority.apply(b, unread: 8))
    XCTAssertEqual(authority.unread, 0)
    XCTAssertFalse(authority.isConfirmed)

    authority.activate(scopeID: nil)
    XCTAssertFalse(authority.isConfirmed)
    XCTAssertNil(authority.begin(scopeID: nil))
  }

  func testUnreadAuthorityWriteInvalidatesPreWriteReadsAndKeepsOldValueUntilFreshQuery() {
    var authority = FleetUnreadAuthority()
    authority.activate(scopeID: "A")
    let preWriteBadge = authority.begin(scopeID: "A")!
    XCTAssertTrue(authority.apply(preWriteBadge, unread: 5))

    let list = authority.begin(scopeID: "A")!
    let more = authority.begin(scopeID: "A")!
    authority.invalidateAfterWrite()

    // A successful write keeps the last value visible but unconfirmed, and
    // rejects every read that started before it.
    XCTAssertEqual(authority.unread, 5)
    XCTAssertFalse(authority.isConfirmed)
    XCTAssertFalse(authority.apply(list, unread: 4))
    XCTAssertFalse(authority.apply(more, unread: 4))
    XCTAssertFalse(authority.acceptsFailure(more))
    XCTAssertEqual(authority.unread, 5)

    // Only a fresh host query confirms the post-write count.
    let fresh = authority.begin(scopeID: "A")!
    XCTAssertTrue(authority.apply(fresh, unread: 3))
    XCTAssertEqual(authority.unread, 3)
    XCTAssertTrue(authority.isConfirmed)
  }

  func testUnreadAuthorityKeepsPostWriteValueWhenFreshQueryFailsOrRepeatsHostCount() {
    var authority = FleetUnreadAuthority()
    authority.activate(scopeID: "A")

    // The host already applied the write before answering a pre-write badge
    // read; a repeated host snapshot after the write must not subtract again.
    let preWriteBadge = authority.begin(scopeID: "A")!
    XCTAssertTrue(authority.apply(preWriteBadge, unread: 3))
    authority.invalidateAfterWrite()

    let failedFresh = authority.begin(scopeID: "A")!
    // The fresh query fails: its failure is reported but nothing is applied.
    XCTAssertTrue(authority.acceptsFailure(failedFresh))
    XCTAssertEqual(authority.unread, 3)
    XCTAssertFalse(authority.isConfirmed)

    let confirmedFresh = authority.begin(scopeID: "A")!
    XCTAssertTrue(authority.apply(confirmedFresh, unread: 3))
    XCTAssertEqual(authority.unread, 3)
    XCTAssertTrue(authority.isConfirmed)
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

  func testOlderSessionPagingUsesEarliestActualSeqNotNextSeq() {
    let base = [FleetSessionPageAnchor(itemId: "s:10", seq: 10), FleetSessionPageAnchor(itemId: "s:20", seq: 20)]
    let older = [FleetSessionPageAnchor(itemId: "s:5", seq: 5), FleetSessionPageAnchor(itemId: "s:8", seq: 8)]

    // The host pages strictly before a seq. NextSeq is the newest item of the
    // page, so the cursor must be the earliest real item instead. A missing
    // nextSeq does not block paging when items exist.
    XCTAssertEqual(FleetSessionOlderPaging.beforeSeq(older: [], base: base, seq: \.seq), 10)
    XCTAssertEqual(FleetSessionOlderPaging.beforeSeq(older: older, base: base, seq: \.seq), 5)
    XCTAssertTrue(FleetSessionOlderPaging.canLoadOlder(base: base, hostHasMore: true, seq: \.seq))
    XCTAssertFalse(FleetSessionOlderPaging.canLoadOlder(base: base, hostHasMore: false, seq: \.seq))
    XCTAssertFalse(FleetSessionOlderPaging.canLoadOlder(base: [FleetSessionPageAnchor](), hostHasMore: true, seq: \.seq))
  }

  func testOlderSessionMergeDeduplicatesOverlapAndKeepsSeqOrder() {
    let base = [FleetSessionPageAnchor(itemId: "s:10", seq: 10), FleetSessionPageAnchor(itemId: "s:11", seq: 11)]
    let first = FleetSessionOlderPaging.merge(
      older: [], base: base, fetched: [
        FleetSessionPageAnchor(itemId: "s:8", seq: 8),
        FleetSessionPageAnchor(itemId: "s:9", seq: 9),
        FleetSessionPageAnchor(itemId: "s:10", seq: 10)
      ],
      itemId: \.itemId, seq: \.seq, beforeSeq: 10, fetchedHasMore: true)
    XCTAssertEqual(first.older.map(\.seq), [8, 9])
    XCTAssertTrue(first.hasMore)

    // A later page overlaps already-loaded turns and repeats an item; the
    // merged older pages stay ordered by seq and each item appears once.
    let second = FleetSessionOlderPaging.merge(
      older: first.older, base: base, fetched: [
        FleetSessionPageAnchor(itemId: "s:6", seq: 6),
        FleetSessionPageAnchor(itemId: "s:6", seq: 6),
        FleetSessionPageAnchor(itemId: "s:8", seq: 8),
        FleetSessionPageAnchor(itemId: "s:9", seq: 9)
      ],
      itemId: \.itemId, seq: \.seq, beforeSeq: 8, fetchedHasMore: false)
    XCTAssertEqual(second.older.map(\.itemId), ["s:6", "s:8", "s:9"])
    XCTAssertEqual(second.older.map(\.seq), [6, 8, 9])
    XCTAssertFalse(second.hasMore)
  }

  func testOlderSessionMergeStopsWhenNoOlderTurnArrives() {
    let base = [FleetSessionPageAnchor(itemId: "s:10", seq: 10), FleetSessionPageAnchor(itemId: "s:11", seq: 11)]
    let older = [FleetSessionPageAnchor(itemId: "s:8", seq: 8), FleetSessionPageAnchor(itemId: "s:9", seq: 9)]

    // Empty, already-loaded, non-older, or overlapping pages add no turn
    // strictly before the cursor and must stop even when the host says more.
    let empty = FleetSessionOlderPaging.merge(
      older: [], base: base, fetched: [], itemId: \.itemId, seq: \.seq, beforeSeq: 10, fetchedHasMore: true)
    XCTAssertEqual(empty.older, [])
    XCTAssertFalse(empty.hasMore)

    let repeated = FleetSessionOlderPaging.merge(
      older: older, base: base,
      fetched: [FleetSessionPageAnchor(itemId: "s:8", seq: 8), FleetSessionPageAnchor(itemId: "s:9", seq: 9)],
      itemId: \.itemId, seq: \.seq, beforeSeq: 8, fetchedHasMore: true)
    XCTAssertEqual(repeated.older, older)
    XCTAssertFalse(repeated.hasMore)

    let wrongDirection = FleetSessionOlderPaging.merge(
      older: older, base: base,
      fetched: [FleetSessionPageAnchor(itemId: "s:10", seq: 10), FleetSessionPageAnchor(itemId: "s:12", seq: 12)],
      itemId: \.itemId, seq: \.seq, beforeSeq: 8, fetchedHasMore: true)
    XCTAssertEqual(wrongDirection.older, older)
    XCTAssertFalse(wrongDirection.hasMore)

    let progressed = FleetSessionOlderPaging.merge(
      older: older, base: base,
      fetched: [FleetSessionPageAnchor(itemId: "s:6", seq: 6), FleetSessionPageAnchor(itemId: "s:8", seq: 8)],
      itemId: \.itemId, seq: \.seq, beforeSeq: 8, fetchedHasMore: true)
    XCTAssertEqual(progressed.older.map(\.seq), [6, 8, 9])
    XCTAssertTrue(progressed.hasMore)
  }

  func testCancelledReadRestoresWhileRealErrorsAndStaleRepliesKeepTheirPaths() {
    XCTAssertEqual(FleetReadFailureRule.action(error: CancellationError(), tokenIsCurrent: true, scopeIsActive: true), .restore)
    XCTAssertEqual(FleetReadFailureRule.action(error: CancellationError(), tokenIsCurrent: false, scopeIsActive: true), .ignore)
    XCTAssertEqual(FleetReadFailureRule.action(error: CancellationError(), tokenIsCurrent: true, scopeIsActive: false), .ignore)

    let realError = G0Transport.FleetRelayError.host(code: "session_not_found")
    XCTAssertEqual(FleetReadFailureRule.action(error: realError, tokenIsCurrent: true, scopeIsActive: true), .report)
    XCTAssertEqual(FleetReadFailureRule.action(error: realError, tokenIsCurrent: false, scopeIsActive: true), .ignore)
    XCTAssertEqual(FleetReadFailureRule.action(error: FleetTestReadError(), tokenIsCurrent: true, scopeIsActive: true), .report)
  }

  private func readFailureAction(
    afterThrowing error: G0Transport.FleetRelayError,
    cancelled: Bool,
    tokenIsCurrent: Bool = true,
    scopeIsActive: Bool = true
  ) async -> FleetReadFailureAction {
    let gate = FleetReadTaskGate()
    let task = Task {
      do {
        await gate.wait()
        throw error
      } catch {
        return FleetReadFailureRule.action(
          error: error, tokenIsCurrent: tokenIsCurrent, scopeIsActive: scopeIsActive)
      }
    }
    if cancelled { task.cancel() }
    await gate.release()
    return await task.value
  }

  func testCancelledTaskWithUnderlyingTransportErrorRestoresWhileStaleOutranksCancellation() async {
    let underlying = G0Transport.FleetRelayError.transport(String(describing: ProbeError.disconnected))

    let cancelledCurrent = await readFailureAction(afterThrowing: underlying, cancelled: true)
    XCTAssertEqual(cancelledCurrent, .restore)

    let cancelledStale = await readFailureAction(afterThrowing: underlying, cancelled: true, tokenIsCurrent: false)
    XCTAssertEqual(cancelledStale, .ignore)
    let cancelledInactiveScope = await readFailureAction(afterThrowing: underlying, cancelled: true, scopeIsActive: false)
    XCTAssertEqual(cancelledInactiveScope, .ignore)

    let activeRealError = await readFailureAction(afterThrowing: underlying, cancelled: false)
    XCTAssertEqual(activeRealError, .report)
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
