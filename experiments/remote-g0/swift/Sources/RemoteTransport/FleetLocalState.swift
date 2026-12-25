// Pure phone-side state for Fleet writes, unread counts and session pagination.
// These rules decide which host's pending write is active, which unread host
// snapshot is authoritative and whether older session pages may survive a
// refresh; keeping them here makes the transitions testable without SwiftUI, a
// network or a live host.

/// Tracks in-flight and unconfirmed Fleet writes per host scope. A write that
/// timed out or lost its reply keeps the original request (including its
/// clientRequestId) for that host until a definite answer or an explicit retry.
public struct FleetScopedWrites<Write: Equatable> {
  public enum Settlement: Equatable, Sendable {
    case succeeded
    case failed
    case unknown
  }

  public private(set) var activeScopeID: String?
  /// Advances only when a successful unpair discards every pending write. An
  /// in-flight write captures it so a reply from before the unpair is dropped
  /// instead of landing on a later pairing.
  public private(set) var generation = 0
  private var inFlightByScope: [String: Write] = [:]
  private var unresolvedByScope: [String: Write] = [:]

  public init() {}

  public var activeInFlight: Write? {
    guard let activeScopeID else { return nil }
    return inFlightByScope[activeScopeID]
  }

  public var activeUnresolved: Write? {
    guard let activeScopeID else { return nil }
    return unresolvedByScope[activeScopeID]
  }

  public var isActiveBlocked: Bool {
    guard let activeScopeID else { return false }
    return isBlocked(for: activeScopeID)
  }

  public func inFlight(for scopeID: String) -> Write? {
    inFlightByScope[scopeID]
  }

  public func unresolved(for scopeID: String) -> Write? {
    unresolvedByScope[scopeID]
  }

  public func isBlocked(for scopeID: String) -> Bool {
    inFlightByScope[scopeID] != nil || unresolvedByScope[scopeID] != nil
  }

  /// Switching hosts only changes the visible scope. Pending writes and
  /// unconfirmed requests stay with their host and are never replayed.
  public mutating func activate(_ scopeID: String?) {
    activeScopeID = scopeID
  }

  /// Starts a fresh write only when this scope has neither an in-flight write
  /// nor an unconfirmed one. Other scopes do not participate.
  public mutating func start(_ write: Write, in scopeID: String) -> Bool {
    guard !isBlocked(for: scopeID) else { return false }
    inFlightByScope[scopeID] = write
    return true
  }

  /// Starts the caller's explicit retry of this scope's unresolved write with
  /// the exact same request identity. It never retries automatically.
  public mutating func retry(_ write: Write, in scopeID: String) -> Bool {
    guard inFlightByScope[scopeID] == nil, unresolvedByScope[scopeID] == write else { return false }
    inFlightByScope[scopeID] = write
    return true
  }

  /// Releases the active scope's unconfirmed write only when it is the exact
  /// request identity the user reviewed. It never resends, never reports
  /// success and never clears another host's pending write.
  @discardableResult
  public mutating func release(_ write: Write, in scopeID: String) -> Bool {
    guard activeScopeID == scopeID,
          inFlightByScope[scopeID] == nil,
          unresolvedByScope[scopeID] == write else { return false }
    unresolvedByScope[scopeID] = nil
    return true
  }

  /// Successful unpair drops every scope's pending write and advances the
  /// generation so replies and retries from before it cannot resurrect the
  /// request. Switching hosts must use `activate(_:)` and never call this.
  public mutating func resetForUnpair() {
    activeScopeID = nil
    inFlightByScope.removeAll()
    unresolvedByScope.removeAll()
    generation += 1
  }

  /// Settles a write only when it is still the active in-flight write of its
  /// own scope. A stale or cross-scope reply changes nothing. Unknown outcomes
  /// keep the write unresolved with its original request identity.
  @discardableResult
  public mutating func settle(_ write: Write, in scopeID: String, as outcome: Settlement) -> Bool {
    guard inFlightByScope[scopeID] == write else { return false }
    inFlightByScope[scopeID] = nil
    switch outcome {
    case .unknown:
      unresolvedByScope[scopeID] = write
    case .succeeded, .failed:
      if unresolvedByScope[scopeID] == write { unresolvedByScope[scopeID] = nil }
    }
    return true
  }
}

/// Stable identity of one turn in a session read page. Seq is the host's
/// monotonically increasing revision position, never a local counter.
public struct FleetSessionPageAnchor: Equatable, Sendable {
  public let itemId: String
  public let seq: Int

  public init(itemId: String, seq: Int) {
    self.itemId = itemId
    self.seq = seq
  }
}

/// Authoritative unread count for the active host scope. Each unread-bearing
/// read gets a sequence when it starts; a successful reply replaces the count
/// only when it belongs to the current scope and is newer than every success
/// already applied. Failed or cancelled reads advance nothing, so a later
/// failure or cancel cannot suppress an earlier read that still succeeds, and
/// an older reply arriving late cannot overwrite a newer success. A successful
/// write invalidates every read started before it while keeping the last
/// confirmed value visible until a fresh host read succeeds.
public struct FleetUnreadAuthority: Equatable, Sendable {
  public struct Request: Equatable, Sendable {
    let scopeID: String
    let sequence: Int
  }

  private var scopeID: String?
  private var nextSequence = 0
  private var appliedSequence = 0
  public private(set) var unread = 0
  /// Whether `unread` comes from a host snapshot accepted since the last scope
  /// switch or successful write. A false value is a retained old count, so
  /// callers must not present it as an exact remaining count.
  public private(set) var isConfirmed = false

  public init() {}

  /// Switches the visible host scope, dropping the previous count and rejecting
  /// every read started before the switch, even if the user later returns to
  /// the same scope.
  public mutating func activate(scopeID: String?) {
    guard scopeID != self.scopeID else { return }
    self.scopeID = scopeID
    unread = 0
    isConfirmed = false
    appliedSequence = nextSequence
  }

  /// Starts a read for the active scope. Reads for another scope or an unpair
  /// state get no request.
  public mutating func begin(scopeID: String?) -> Request? {
    guard let scopeID, scopeID == self.scopeID else { return nil }
    nextSequence += 1
    return Request(scopeID: scopeID, sequence: nextSequence)
  }

  /// Applies a successful host snapshot only when its request belongs to the
  /// current scope and is newer than every success already applied. Returns
  /// whether the snapshot was applied.
  @discardableResult
  public mutating func apply(_ request: Request, unread: Int) -> Bool {
    guard request.scopeID == scopeID,
          request.sequence > appliedSequence,
          request.sequence <= nextSequence else { return false }
    appliedSequence = request.sequence
    self.unread = max(0, unread)
    isConfirmed = true
    return true
  }

  /// Whether a failed read may still change state for its scope. Failures never
  /// advance the applied snapshot, and a failure superseded by a newer success
  /// or a write boundary is ignored.
  public func acceptsFailure(_ request: Request) -> Bool {
    request.scopeID == scopeID
      && request.sequence > appliedSequence
      && request.sequence == nextSequence
  }

  /// A successful write invalidates every read started before it. The last
  /// value stays visible but unconfirmed until a fresh host read succeeds.
  public mutating func invalidateAfterWrite() {
    appliedSequence = nextSequence
    isConfirmed = false
  }
}

/// Whether an already-loaded list may start loading its next page. A refresh
/// in progress uses the same token as the list but still holds the old cursor,
/// so paging must wait for the refresh to replace that cursor first.
public struct FleetPagingGate: Equatable, Sendable {
  public let hasLoadedValue: Bool
  public let hasCursor: Bool
  public let isRefreshing: Bool
  public let isLoadingMore: Bool

  public init(hasLoadedValue: Bool, hasCursor: Bool, isRefreshing: Bool, isLoadingMore: Bool) {
    self.hasLoadedValue = hasLoadedValue
    self.hasCursor = hasCursor
    self.isRefreshing = isRefreshing
    self.isLoadingMore = isLoadingMore
  }

  public var canStartMore: Bool {
    hasLoadedValue && hasCursor && !isRefreshing && !isLoadingMore
  }
}

/// How a successful schedule write changes a loaded filtered page and its total.
/// An update for a row that is not on the loaded page cannot tell whether the
/// filter membership changed, so it asks the caller to reload the host list.
public struct FleetScheduleMutationPlan: Equatable, Sendable {
  public enum Change: Equatable, Sendable {
    case replace
    case insert
    case remove
    case ignore
    case reload
  }

  /// The schedules screen state a successful write applies to. Only rows loaded
  /// for the active host and filter can be patched in place.
  public enum ListState: Equatable, Sendable {
    case idle
    case loading
    case loaded
    case failed
    case unsupported
  }

  public let change: Change
  public let totalDelta: Int

  public static func make(
    listState: ListState,
    loadedFilterMatches: Bool,
    created: Bool,
    existedInPage: Bool,
    matchesFilter: Bool
  ) -> FleetScheduleMutationPlan {
    switch listState {
    case .idle, .loading, .failed:
      return FleetScheduleMutationPlan(change: .reload, totalDelta: 0)
    case .unsupported:
      return FleetScheduleMutationPlan(change: .ignore, totalDelta: 0)
    case .loaded:
      guard loadedFilterMatches else { return FleetScheduleMutationPlan(change: .reload, totalDelta: 0) }
      return make(created: created, existedInPage: existedInPage, matchesFilter: matchesFilter)
    }
  }

  /// A confirmed deletion can remove a row from the loaded page only when that
  /// page belongs to the active host and filter; other states reload, except an
  /// unsupported host.
  public static func removalNeedsReload(listState: ListState, loadedFilterMatches: Bool) -> Bool {
    switch listState {
    case .idle, .loading, .failed: return true
    case .unsupported: return false
    case .loaded: return !loadedFilterMatches
    }
  }

  public static func make(
    created: Bool,
    existedInPage: Bool,
    matchesFilter: Bool
  ) -> FleetScheduleMutationPlan {
    if existedInPage {
      return matchesFilter
        ? FleetScheduleMutationPlan(change: .replace, totalDelta: 0)
        : FleetScheduleMutationPlan(change: .remove, totalDelta: -1)
    }
    if created {
      return matchesFilter
        ? FleetScheduleMutationPlan(change: .insert, totalDelta: 1)
        : FleetScheduleMutationPlan(change: .ignore, totalDelta: 0)
    }
    return FleetScheduleMutationPlan(change: .reload, totalDelta: 0)
  }
}

/// Total for a filtered list after newly read notifications. Unknown ids leave
/// the total untrusted and ask for a host reload instead of guessing a delta.
public enum FleetFilteredTotalRule {
  public static func afterNotificationRead(
    current: Int,
    newlyRead: Int,
    unreadOnly: Bool,
    hasUnknownIDs: Bool
  ) -> Int? {
    if hasUnknownIDs { return nil }
    guard unreadOnly else { return current }
    return max(0, current - max(0, newlyRead))
  }
}

public enum FleetSessionOlderRetention {
  /// Retains already-read older pages across a same-session refresh only when
  /// the refreshed base still starts with every turn of the previous base and
  /// every retained older turn sits strictly before that base without overlap.
  /// Otherwise the caller must drop the older pages instead of splicing them.
  public static func canRetainOlder(
    older: [FleetSessionPageAnchor],
    previousBase: [FleetSessionPageAnchor],
    refreshedBase: [FleetSessionPageAnchor]
  ) -> Bool {
    guard !older.isEmpty, !previousBase.isEmpty,
          refreshedBase.count >= previousBase.count,
          zip(previousBase, refreshedBase).allSatisfy({ $0.itemId == $1.itemId && $0.seq == $1.seq }),
          let firstSeq = refreshedBase.first?.seq else { return false }
    let baseIDs = Set(refreshedBase.map(\.itemId))
    let olderIDs = Set(older.map(\.itemId))
    guard olderIDs.count == older.count else { return false }
    return older.allSatisfy { item in
      !baseIDs.contains(item.itemId) && item.seq < firstSeq
    }
  }
}

public struct FleetSessionOlderMerge<Item> {
  public let older: [Item]
  public let hasMore: Bool
}

/// Older-direction session paging. The host pages backwards strictly before a
/// seq (`rev_seq < beforeSeq`), so the cursor is the earliest real item already
/// loaded — never the page's `nextSeq`, which is the newest item of the page.
public enum FleetSessionOlderPaging {
  /// Whether an initial page can request turns older than it. A page with no
  /// items has no seq to page before, and a missing `nextSeq` does not block
  /// paging when real items are present.
  public static func canLoadOlder<Item>(base: [Item], hostHasMore: Bool, seq: (Item) -> Int) -> Bool {
    hostHasMore && base.map(seq).min() != nil
  }

  /// The next `beforeSeq` is the earliest seq actually loaded across retained
  /// older pages and the current base.
  public static func beforeSeq<Item>(older: [Item], base: [Item], seq: (Item) -> Int) -> Int? {
    (older + base).map(seq).min()
  }

  /// Adds a fetched older page to the already-loaded older turns. Turns already
  /// in the base or in older pages are dropped by itemId; turns at or after the
  /// requested boundary are ignored; the result stays ordered by seq. A page
  /// that adds no turn strictly before `beforeSeq` makes no progress and stops
  /// further older reads even when the host still says `hasMore`.
  public static func merge<Item>(
    older: [Item],
    base: [Item],
    fetched: [Item],
    itemId: (Item) -> String,
    seq: (Item) -> Int,
    beforeSeq: Int,
    fetchedHasMore: Bool
  ) -> FleetSessionOlderMerge<Item> {
    var seen = Set(base.map(itemId))
    for item in older { seen.insert(itemId(item)) }
    var merged = older
    for item in fetched where seq(item) < beforeSeq {
      if seen.insert(itemId(item)).inserted {
        merged.append(item)
      }
    }
    merged.sort { left, right in
      let leftSeq = seq(left), rightSeq = seq(right)
      return leftSeq == rightSeq ? itemId(left) < itemId(right) : leftSeq < rightSeq
    }
    let progressed = merged.contains { seq($0) < beforeSeq }
    return FleetSessionOlderMerge(older: merged, hasMore: fetchedHasMore && progressed)
  }
}

/// What a failed read may change. SwiftUI cancels a view's `.task` when the
/// view disappears or changes identity; that cancellation is not a host error,
/// so it restores the previous state instead of leaving a failure or spinner.
/// A cancelled task may surface the transport's underlying disconnect error
/// instead of `CancellationError`, so cancellation is read from the task too.
/// A stale request cannot touch newer state, and a real error is reported.
public enum FleetReadFailureAction: Equatable, Sendable {
  case ignore
  case restore
  case report
}

public enum FleetReadFailureRule {
  public static func action(error: Error, tokenIsCurrent: Bool, scopeIsActive: Bool) -> FleetReadFailureAction {
    guard tokenIsCurrent, scopeIsActive else { return .ignore }
    return error is CancellationError || Task.isCancelled ? .restore : .report
  }
}
