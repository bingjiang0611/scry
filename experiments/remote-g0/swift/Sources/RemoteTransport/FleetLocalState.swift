// Pure phone-side state for Fleet writes and session pagination. These rules
// decide which host's pending write is active and whether older session pages
// may survive a refresh; keeping them here makes the transitions testable
// without SwiftUI, a network or a live host.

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
