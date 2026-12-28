import Foundation
import Observation
import RemoteTransport

// The transport seam the store writes against. RemoteRunClient conforms in
// FleetClientBridge.swift; isolation checks supply a fake.
protocol FleetTransport {
  func fleet(_ request: Data, write: Bool) async throws -> Data
}

// Phone-side state for schedules, run history, notifications and result
// sessions. Every value shown comes from a host reply; a lost write reply stays
// unresolved (not success, not failure) and is retried with the same request.
@MainActor
@Observable
final class FleetStore {
  enum LoadState<T: Equatable>: Equatable {
    case idle
    case loading
    case loaded(T)
    case failed(FleetFailure)
    case unsupported(FleetFailure)

    var value: T? {
      if case let .loaded(value) = self { return value }
      return nil
    }
    var failure: FleetFailure? {
      switch self {
      case let .failed(failure), let .unsupported(failure): return failure
      default: return nil
      }
    }
    var isLoading: Bool {
      if case .loading = self { return true }
      return false
    }
    var isUnsupported: Bool {
      if case .unsupported = self { return true }
      return false
    }
  }

  enum ScheduleFilter: String, CaseIterable, Identifiable, Sendable {
    case all, active, paused, completed

    var id: String { rawValue }

    var title: String {
      switch self {
      case .all: return "全部"
      case .active: return "已启用"
      case .paused: return "已暂停"
      case .completed: return "已完成"
      }
    }

    var requestValue: String? { self == .all ? nil : rawValue }

    func matches(_ state: ScheduleState) -> Bool {
      switch self {
      case .all: return true
      case .active: return state == .active
      case .paused: return state == .paused
      case .completed: return state == .completed
      }
    }
  }

  struct PendingWrite: Equatable, Sendable {
    let scopeID: String
    let request: FleetRequest
    let clientRequestId: String

    func observation(in runs: [FleetScheduleRun]) -> (FleetScheduleRun, FleetRunAction)? {
      switch request {
      case let .scheduleRun(scheduleId, clientRequestId):
        let matches = runs.filter { $0.matchesManualStart(scheduleId: scheduleId, clientRequestId: clientRequestId) }
        guard matches.count == 1 else { return nil }
        return (matches[0], .start)
      case let .scheduleStop(scheduleId, runId, _):
        // History carries the start request ID. Only the target's terminal
        // state proves a lost stop is no longer needed.
        return runs.first { $0.scheduleId == scheduleId && $0.id == runId && $0.status.isTerminal }
          .map { ($0, .stop) }
      default: return nil
      }
    }
  }

  enum Notice: Equatable {
    case success(String)
    case run(FleetScheduleRun, FleetRunAction)
    case failed(String, code: String?)
    case unknown(PendingWrite, detail: String?)
    // The user released an unconfirmed write without resending it. The host
    // outcome stays unknown, so this is never shown as success.
    case released(String)
  }

  enum WriteOutcome: Equatable {
    case succeeded
    case run(FleetRunStatus)
    case failed(String)
    case unknown(String)
  }

  struct SessionReadKey: Hashable, Sendable {
    let machineId: String?
    let sessionKey: String
  }

  struct SessionReadState: Equatable {
    var base: LoadState<FleetSessionReadPage> = .idle
    var older: [FleetSessionItem] = []
    var olderHasMore = false
    var olderLoading = false
    var olderFailure: FleetFailure?
    var refreshing = false
    var refreshFailure: FleetFailure?

    var items: [FleetSessionItem] { older + (base.value?.items ?? []) }
  }

  private(set) var activeScopeID: String?
  private var client: (any FleetTransport)?

  private(set) var schedules: LoadState<[FleetSchedule]> = .idle
  private(set) var schedulesNextCursor: String?
  private(set) var schedulesTotal = 0
  private(set) var schedulesRefreshing = false
  private(set) var schedulesRefreshFailure: FleetFailure?
  private(set) var schedulesMoreFailure: FleetFailure?
  private(set) var schedulesLoadingMore = false
  var scheduleFilter: ScheduleFilter = .all
  private var schedulesLoadedFilter: ScheduleFilter?
  private var schedulesToken = 0

  private(set) var machines: LoadState<[FleetMachineSummary]> = .idle
  private(set) var dependencyCandidates: LoadState<[FleetSchedule]> = .idle
  private var dependencyCandidatesToken = 0
  private var machinesToken = 0
  private(set) var providers: [String: LoadState<FleetProvidersEnvelope>] = [:]
  private(set) var providersRefreshFailure: [String: FleetFailure] = [:]
  private var providerTokens: [String: Int] = [:]
  struct PlacementCheck: Equatable {
    let editorID: UUID
    let request: FleetRequest

    init(editorID: UUID, draft: ScheduleDraft) {
      self.editorID = editorID
      request = .machineSelect(placement: draft.placement, workspace: draft.workspace, models: draft.models)
    }
  }

  private var placementProbe: (key: PlacementCheck, result: LoadState<FleetMachineSelectionResult>)?
  private var placementProbeToken = 0

  private(set) var history: [String: LoadState<FleetScheduleRunPage>] = [:]
  private(set) var historyNextCursor: [String: String] = [:]
  private(set) var historyRefreshing: Set<String> = []
  private(set) var historyRefreshFailure: [String: FleetFailure] = [:]
  private(set) var historyMoreFailure: [String: FleetFailure] = [:]
  private(set) var historyLoadingMore: Set<String> = []
  private var historyTokens: [String: Int] = [:]

  private(set) var notifications: LoadState<[FleetNotification]> = .idle
  private(set) var notificationsNextCursor: String?
  private(set) var notificationsTotal = 0
  /// Host-confirmed unread count for the active scope. Nil means the retained
  /// count is stale or unknown and must not be presented as an exact value.
  var confirmedUnread: Int? {
    unreadAuthority.isConfirmed ? unreadAuthority.unread : nil
  }
  private(set) var notificationsRefreshing = false
  private(set) var notificationsRefreshFailure: FleetFailure?
  private(set) var notificationsMoreFailure: FleetFailure?
  private(set) var notificationsLoadingMore = false
  var notificationsUnreadOnly = false
  private var notificationsToken = 0
  private var unreadAuthority = FleetUnreadAuthority()
  private(set) var fleetUnsupported = false
  private var lastUnreadRefresh: Date?

  private(set) var sessions: [SessionReadKey: SessionReadState] = [:]
  private var sessionTokens: [SessionReadKey: Int] = [:]
  // Monotonic across scope resets and unpair. Per-key token dictionaries are
  // cleared on reset, so reusing local counters would let an old-scope reply
  // match a new read with the same scope and key.
  private var readTokenSequence = 0

  private var noticeByScope: [String: Notice] = [:]
  private var writes = FleetScopedWrites<PendingWrite>()

  init(client: (any FleetTransport)? = nil) {
    self.client = client
  }

  private var activeWriteScope: String { activeScopeID ?? "" }

  var notice: Notice? { noticeByScope[activeWriteScope] }
  var writeInFlight: PendingWrite? { writes.activeInFlight }
  var unresolvedWrite: PendingWrite? { writes.activeUnresolved }
  var isWriteBlocked: Bool { writes.isActiveBlocked }

  var activeUnresolvedWrite: PendingWrite? {
    guard activeScopeID != nil else { return nil }
    return writes.activeUnresolved
  }

  // MARK: - Scope & lifecycle

  // Views call this before loading. Switching hosts drops the active host's
  // lists; each host keeps its own in-flight or unconfirmed write and notice
  // until a definite answer or an explicit retry. Switching never replays one.
  func activate(scopeID: String, client: (any FleetTransport)?) {
    self.client = client
    writes.activate(scopeID)
    guard activeScopeID != scopeID else { return }
    activeScopeID = scopeID
    resetLoadedState()
  }

  // A successful unpair drops every host's Fleet state: pending writes, notices,
  // loaded lists and result sessions. Advancing the write generation and read
  // tokens rejects replies that were already in flight; switching hosts goes
  // through activate(_:client:) and never clears another host's pending write.
  func resetForUnpair() {
    activeScopeID = nil
    client = nil
    writes.resetForUnpair()
    noticeByScope = [:]
    resetLoadedState()
  }

  private func nextReadToken() -> Int {
    readTokenSequence += 1
    return readTokenSequence
  }

  private func resetLoadedState() {
    schedulesToken += 1
    machinesToken += 1
    dependencyCandidatesToken += 1
    placementProbeToken += 1
    notificationsToken += 1
    unreadAuthority.activate(scopeID: activeScopeID)
    schedules = .idle
    schedulesNextCursor = nil
    schedulesTotal = 0
    schedulesRefreshing = false
    schedulesRefreshFailure = nil
    schedulesMoreFailure = nil
    schedulesLoadingMore = false
    scheduleFilter = .all
    schedulesLoadedFilter = nil
    machines = .idle
    dependencyCandidates = .idle
    providers = [:]
    providersRefreshFailure = [:]
    providerTokens = [:]
    placementProbe = nil
    history = [:]
    historyNextCursor = [:]
    historyRefreshing = []
    historyRefreshFailure = [:]
    historyMoreFailure = [:]
    historyLoadingMore = []
    historyTokens = [:]
    notifications = .idle
    notificationsNextCursor = nil
    notificationsTotal = 0
    notificationsRefreshing = false
    notificationsRefreshFailure = nil
    notificationsMoreFailure = nil
    notificationsLoadingMore = false
    notificationsUnreadOnly = false
    fleetUnsupported = false
    lastUnreadRefresh = nil
    sessions = [:]
    sessionTokens = [:]
  }

  private func setNotice(_ notice: Notice?, for scopeID: String) {
    noticeByScope[scopeID] = notice
  }

  // A cancelled read cannot restore an older `.loading` placeholder because
  // that request is gone; loaded values, real failures and unsupported hosts
  // stay exactly as they were before the cancelled attempt.
  private static func restoredAfterCancellation<T>(_ previous: LoadState<T>) -> LoadState<T> {
    if case .loading = previous { return .idle }
    return previous
  }

  func dismissNotice() {
    setNotice(nil, for: activeWriteScope)
  }

  // MARK: - Schedules

  func loadSchedules(keepVisible: Bool = false) async {
    guard let client else {
      if schedules.value == nil { schedules = .failed(FleetFailure(kind: .unpaired)) }
      return
    }
    let previousSchedules = schedules
    let previousLoadedFilter = schedulesLoadedFilter
    let previousRefreshFailure = schedulesRefreshFailure
    let previousMoreFailure = schedulesMoreFailure
    let scopeID = activeScopeID
    schedulesToken += 1
    let token = schedulesToken
    let filter = scheduleFilter
    let canKeepVisible = keepVisible && schedules.value != nil && schedulesLoadedFilter == filter
    if canKeepVisible {
      schedulesRefreshing = true
    } else {
      schedules = .loading
      schedulesLoadedFilter = nil
      schedulesRefreshing = false
    }
    schedulesLoadingMore = false
    schedulesRefreshFailure = nil
    schedulesMoreFailure = nil
    do {
      let request = FleetRequest.scheduleList(state: filter.requestValue, cursor: nil, limit: nil)
      let data = try await client.fleet(try request.encoded(), write: false)
      let page = try FleetDecode.schedules(data)
      guard token == schedulesToken, scopeID == activeScopeID else { return }
      guard filter == scheduleFilter else {
        // The list now shows another filter; a reply for the old one cannot land.
        resetSchedulesAfterFilterChange()
        return
      }
      schedulesRefreshing = false
      schedules = .loaded(page.schedules)
      schedulesLoadedFilter = filter
      schedulesNextCursor = page.nextCursor
      schedulesTotal = page.total
      fleetUnsupported = false
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == schedulesToken,
                                               scopeIsActive: scopeID == activeScopeID)
      guard action != .ignore else { return }
      guard filter == scheduleFilter else {
        resetSchedulesAfterFilterChange()
        return
      }
      if action == .restore {
        schedules = Self.restoredAfterCancellation(previousSchedules)
        schedulesLoadedFilter = previousLoadedFilter
        schedulesRefreshing = false
        schedulesRefreshFailure = previousRefreshFailure
        schedulesMoreFailure = previousMoreFailure
        return
      }
      schedulesRefreshing = false
      let failure = FleetFailure.classify(error)
      if failure.isUnsupported {
        fleetUnsupported = true
        schedules = .unsupported(failure)
        schedulesLoadedFilter = nil
      } else if schedules.value != nil {
        schedulesRefreshFailure = failure
      } else {
        schedules = .failed(failure)
        schedulesLoadedFilter = nil
      }
    }
  }

  private func resetSchedulesAfterFilterChange() {
    schedules = .idle
    schedulesLoadedFilter = nil
    schedulesRefreshing = false
    schedulesLoadingMore = false
  }

  func loadMoreSchedules() async {
    let gate = FleetPagingGate(hasLoadedValue: schedules.value != nil,
                               hasCursor: schedulesNextCursor != nil,
                               isRefreshing: schedulesRefreshing,
                               isLoadingMore: schedulesLoadingMore)
    guard let client, gate.canStartMore, let cursor = schedulesNextCursor else { return }
    let scopeID = activeScopeID
    let token = schedulesToken
    let filter = scheduleFilter
    guard schedulesLoadedFilter == filter else { return }
    let previousMoreFailure = schedulesMoreFailure
    schedulesLoadingMore = true
    schedulesMoreFailure = nil
    do {
      let request = FleetRequest.scheduleList(state: filter.requestValue, cursor: cursor, limit: nil)
      let data = try await client.fleet(try request.encoded(), write: false)
      let page = try FleetDecode.schedules(data)
      guard token == schedulesToken, scopeID == activeScopeID else { return }
      guard filter == scheduleFilter, schedulesLoadedFilter == filter else {
        resetSchedulesAfterFilterChange()
        return
      }
      schedulesLoadingMore = false
      if case let .loaded(existing) = schedules {
        var merged = existing
        for item in page.schedules where !merged.contains(where: { $0.id == item.id }) {
          merged.append(item)
        }
        schedules = .loaded(merged)
      }
      schedulesNextCursor = page.nextCursor
      schedulesTotal = page.total
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == schedulesToken,
                                               scopeIsActive: scopeID == activeScopeID)
      guard action != .ignore else { return }
      schedulesLoadingMore = false
      guard filter == scheduleFilter else {
        resetSchedulesAfterFilterChange()
        return
      }
      schedulesMoreFailure = action == .restore ? previousMoreFailure : FleetFailure.classify(error)
    }
  }

  // MARK: - Machines & providers

  func loadMachines(keepVisible: Bool = false) async {
    guard let client else {
      if machines.value == nil { machines = .failed(FleetFailure(kind: .unpaired)) }
      return
    }
    let previousMachines = machines
    let scopeID = activeScopeID
    machinesToken += 1
    let token = machinesToken
    if !keepVisible || machines.value == nil { machines = .loading }
    do {
      let data = try await client.fleet(try FleetRequest.machineList.encoded(), write: false)
      let list = try FleetDecode.machines(data)
      guard token == machinesToken, scopeID == activeScopeID else { return }
      machines = .loaded(list)
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == machinesToken,
                                               scopeIsActive: scopeID == activeScopeID)
      switch action {
      case .ignore:
        return
      case .restore:
        machines = Self.restoredAfterCancellation(previousMachines)
      case .report:
        let failure = FleetFailure.classify(error)
        if failure.isUnsupported {
          machines = .unsupported(failure)
        } else if machines.value == nil {
          machines = .failed(failure)
        }
      }
    }
  }

  // Dependencies pick from the complete schedule list, independent of the list
  // screen's current filter. Only the host's first page is available here.
  func loadDependencyCandidates() async {
    guard let client else {
      if dependencyCandidates.value == nil { dependencyCandidates = .failed(FleetFailure(kind: .unpaired)) }
      return
    }
    let previousCandidates = dependencyCandidates
    let scopeID = activeScopeID
    dependencyCandidatesToken += 1
    let token = dependencyCandidatesToken
    if dependencyCandidates.value == nil { dependencyCandidates = .loading }
    do {
      let request = FleetRequest.scheduleList(state: nil, cursor: nil, limit: FleetLimits.scheduleListMaxLimit)
      let data = try await client.fleet(try request.encoded(), write: false)
      let page = try FleetDecode.schedules(data)
      guard token == dependencyCandidatesToken, scopeID == activeScopeID else { return }
      dependencyCandidates = .loaded(page.schedules)
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == dependencyCandidatesToken,
                                               scopeIsActive: scopeID == activeScopeID)
      switch action {
      case .ignore:
        return
      case .restore:
        dependencyCandidates = Self.restoredAfterCancellation(previousCandidates)
      case .report:
        let failure = FleetFailure.classify(error)
        if failure.isUnsupported {
          dependencyCandidates = .unsupported(failure)
        } else if dependencyCandidates.value == nil {
          dependencyCandidates = .failed(failure)
        }
      }
    }
  }

  // A transient refresh failure keeps the last loaded list for this machine
  // and exposes a retry banner. A failed pairing or authorization, an
  // unsupported host, or an answer for an unusable target drops the cache.
  private static func retainsProviderList(after failure: FleetFailure) -> Bool {
    switch failure.kind {
    case .offline, .invalidReply, .busy:
      return true
    case .unpaired, .unsupported, .cancelled:
      return false
    case let .host(code):
      if failure.isAuthorization || failure.isUnsupported { return false }
      return !["unpaired", "fleet_unknown_peer", "invalid_request",
               "machine_unavailable", "machine_not_found", "not_found"].contains(code)
    }
  }

  func loadProviders(machineId: String, refresh: Bool = false) async {
    guard let client else {
      providers[machineId] = .failed(FleetFailure(kind: .unpaired))
      providersRefreshFailure[machineId] = nil
      return
    }
    let previousProviders = providers[machineId]
    let previousRefreshFailure = providersRefreshFailure[machineId]
    let scopeID = activeScopeID
    let token = nextReadToken()
    providerTokens[machineId] = token
    if providers[machineId]?.value == nil { providers[machineId] = .loading }
    providersRefreshFailure[machineId] = nil
    do {
      let request = FleetRequest.machineProviders(machineId: machineId, refresh: refresh ? true : nil)
      let data = try await client.fleet(try request.encoded(), write: false)
      let result = try FleetDecode.providers(data)
      guard token == providerTokens[machineId], scopeID == activeScopeID else { return }
      providers[machineId] = .loaded(result)
      providersRefreshFailure[machineId] = nil
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == providerTokens[machineId],
                                               scopeIsActive: scopeID == activeScopeID)
      switch action {
      case .ignore:
        return
      case .restore:
        providers[machineId] = previousProviders.map { Self.restoredAfterCancellation($0) }
        providersRefreshFailure[machineId] = previousRefreshFailure
      case .report:
        let failure = FleetFailure.classify(error)
        if failure.isUnsupported {
          providers[machineId] = .unsupported(failure)
          providersRefreshFailure[machineId] = nil
        } else if providers[machineId]?.value != nil, Self.retainsProviderList(after: failure) {
          providersRefreshFailure[machineId] = failure
        } else {
          providers[machineId] = .failed(failure)
          providersRefreshFailure[machineId] = nil
        }
      }
    }
  }

  func placementResult(for key: PlacementCheck?) -> LoadState<FleetMachineSelectionResult> {
    guard let key, let placementProbe, placementProbe.key == key else { return .idle }
    return placementProbe.result
  }

  func probePlacement(_ key: PlacementCheck) async {
    guard let client else {
      placementProbe = (key, .failed(FleetFailure(kind: .unpaired)))
      return
    }
    let previousProbe = placementResult(for: key)
    let scopeID = activeScopeID
    placementProbeToken += 1
    let token = placementProbeToken
    placementProbe = (key, .loading)
    do {
      let data = try await client.fleet(try key.request.encoded(), write: false)
      let result = try FleetDecode.selection(data)
      guard token == placementProbeToken, scopeID == activeScopeID else { return }
      placementProbe = (key, .loaded(result))
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == placementProbeToken,
                                               scopeIsActive: scopeID == activeScopeID)
      switch action {
      case .ignore:
        return
      case .restore:
        placementProbe = (key, Self.restoredAfterCancellation(previousProbe))
      case .report:
        let failure = FleetFailure.classify(error)
        placementProbe = (key, failure.isUnsupported ? .unsupported(failure) : .failed(failure))
      }
    }
  }

  // MARK: - Run history

  // Control replies and history travel on separate lanes. A terminal run
  // is immutable, even after moving off the first page of results.
  private func mergeRun(_ run: FleetScheduleRun, previous: FleetScheduleRun?, scopeID: String) throws -> FleetScheduleRun {
    var known = previous
    if case let .run(prior, _) = noticeByScope[scopeID], prior.scheduleId == run.scheduleId, prior.id == run.id {
      if known == nil || prior.status.isTerminal { known = prior }
    }
    guard let known else { return run }
    if known.clientRequestId != nil || run.clientRequestId != nil {
      guard known.trigger == run.trigger, known.origin == run.origin, known.clientRequestId == run.clientRequestId
      else { throw FleetDecodeError.invalidReply("manual run identity changed") }
    }
    if known.status.isTerminal { return known }
    if run.status.isTerminal || run.stopPending || !known.stopPending { return run }
    var latest = run
    latest.stopReason = known.stopReason
    return latest
  }

  private func mergeHistory(_ page: FleetScheduleRunPage, previous: [FleetScheduleRun],
                            keeping: [FleetScheduleRun]) throws -> FleetScheduleRunPage {
    var rows = keeping
    var indices = Dictionary(uniqueKeysWithValues: rows.indices.map { (rows[$0].id, $0) })
    let previousByID = Dictionary(uniqueKeysWithValues: previous.map { ($0.id, $0) })
    for run in page.runs {
      let index = indices[run.id]
      let merged = try mergeRun(run, previous: index.map { rows[$0] } ?? previousByID[run.id], scopeID: activeWriteScope)
      if let index {
        rows[index] = merged
      } else {
        indices[run.id] = rows.count
        rows.append(merged)
      }
    }
    if let pending = writeInFlight ?? activeUnresolvedWrite,
       let (run, action) = pending.observation(in: rows) {
      if writeInFlight == nil { writes.release(pending, in: activeWriteScope) }
      setNotice(.run(run, action), for: activeWriteScope)
    } else if case let .run(prior, action) = notice,
              let current = rows.first(where: { $0.id == prior.id && $0.scheduleId == prior.scheduleId }) {
      setNotice(.run(current, action), for: activeWriteScope)
    }
    return FleetScheduleRunPage(runs: rows, nextCursor: page.nextCursor, total: max(page.total, rows.count))
  }

  func loadHistory(scheduleId: String, keepVisible: Bool = false) async {
    guard let client else {
      if history[scheduleId]?.value == nil { history[scheduleId] = .failed(FleetFailure(kind: .unpaired)) }
      return
    }
    let previousHistory = history[scheduleId]
    let previousNotice = notice
    let previousRefreshFailure = historyRefreshFailure[scheduleId]
    let previousMoreFailure = historyMoreFailure[scheduleId]
    let scopeID = activeScopeID
    let token = nextReadToken()
    historyTokens[scheduleId] = token
    if keepVisible, history[scheduleId]?.value != nil {
      historyRefreshing.insert(scheduleId)
    } else {
      history[scheduleId] = .loading
      historyRefreshing.remove(scheduleId)
    }
    historyLoadingMore.remove(scheduleId)
    historyRefreshFailure[scheduleId] = nil
    historyMoreFailure[scheduleId] = nil
    do {
      let request = FleetRequest.scheduleHistory(scheduleId: scheduleId, cursor: nil, limit: nil)
      let data = try await client.fleet(try request.encoded(), write: false)
      let page = try FleetDecode.runs(data, scheduleId: scheduleId)
      guard token == historyTokens[scheduleId], scopeID == activeScopeID else { return }
      let previous = history[scheduleId]?.value ?? previousHistory?.value
      // A read started before a write may not include the new run at all.
      // Retain only the rows that changed while this request was in flight.
      var changed: [FleetScheduleRun] = []
      if let current = history[scheduleId]?.value, current != previousHistory?.value {
        let before = Dictionary(uniqueKeysWithValues: (previousHistory?.value?.runs ?? []).map { ($0.id, $0) })
        changed = current.runs.filter { before[$0.id] != $0 }
      } else if notice != previousNotice, case let .run(run, _) = notice, run.scheduleId == scheduleId {
        changed = [run]
      }
      let merged = try mergeHistory(page, previous: previous?.runs ?? [], keeping: changed)
      historyRefreshing.remove(scheduleId)
      history[scheduleId] = .loaded(merged)
      historyNextCursor[scheduleId] = page.nextCursor
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == historyTokens[scheduleId],
                                               scopeIsActive: scopeID == activeScopeID)
      switch action {
      case .ignore:
        return
      case .restore:
        if history[scheduleId]?.isLoading == true {
          history[scheduleId] = previousHistory.map { Self.restoredAfterCancellation($0) }
        }
        historyRefreshing.remove(scheduleId)
        historyLoadingMore.remove(scheduleId)
        historyRefreshFailure[scheduleId] = previousRefreshFailure
        historyMoreFailure[scheduleId] = previousMoreFailure
      case .report:
        historyRefreshing.remove(scheduleId)
        let failure = FleetFailure.classify(error)
        if failure.isUnsupported {
          history[scheduleId] = .unsupported(failure)
        } else if history[scheduleId]?.value != nil {
          historyRefreshFailure[scheduleId] = failure
        } else {
          history[scheduleId] = .failed(failure)
        }
      }
    }
  }

  func loadMoreHistory(scheduleId: String) async {
    let gate = FleetPagingGate(hasLoadedValue: history[scheduleId]?.value != nil,
                               hasCursor: historyNextCursor[scheduleId] != nil,
                               isRefreshing: historyRefreshing.contains(scheduleId),
                               isLoadingMore: historyLoadingMore.contains(scheduleId))
    guard let client, gate.canStartMore, let cursor = historyNextCursor[scheduleId],
          let token = historyTokens[scheduleId] else { return }
    let scopeID = activeScopeID
    let previousMoreFailure = historyMoreFailure[scheduleId]
    historyLoadingMore.insert(scheduleId)
    historyMoreFailure[scheduleId] = nil
    do {
      let request = FleetRequest.scheduleHistory(scheduleId: scheduleId, cursor: cursor, limit: nil)
      let data = try await client.fleet(try request.encoded(), write: false)
      let page = try FleetDecode.runs(data, scheduleId: scheduleId)
      guard token == historyTokens[scheduleId], scopeID == activeScopeID else { return }
      historyLoadingMore.remove(scheduleId)
      if case let .loaded(existing) = history[scheduleId] {
        history[scheduleId] = .loaded(try mergeHistory(page, previous: existing.runs, keeping: existing.runs))
      }
      historyNextCursor[scheduleId] = page.nextCursor
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == historyTokens[scheduleId],
                                               scopeIsActive: scopeID == activeScopeID)
      guard action != .ignore else { return }
      historyLoadingMore.remove(scheduleId)
      historyMoreFailure[scheduleId] = action == .restore ? previousMoreFailure : FleetFailure.classify(error)
    }
  }

  // MARK: - Notifications

  func loadNotifications(keepVisible: Bool = false) async {
    guard let client else {
      if notifications.value == nil { notifications = .failed(FleetFailure(kind: .unpaired)) }
      return
    }
    let previousNotifications = notifications
    let previousRefreshFailure = notificationsRefreshFailure
    let previousMoreFailure = notificationsMoreFailure
    let scopeID = activeScopeID
    notificationsToken += 1
    let token = notificationsToken
    let unreadRequest = unreadAuthority.begin(scopeID: scopeID)
    let unreadOnly = notificationsUnreadOnly
    if keepVisible, notifications.value != nil {
      notificationsRefreshing = true
    } else {
      notifications = .loading
      notificationsRefreshing = false
    }
    notificationsLoadingMore = false
    notificationsRefreshFailure = nil
    notificationsMoreFailure = nil
    do {
      let request = FleetRequest.notificationList(unreadOnly: unreadOnly, cursor: nil, limit: nil)
      let data = try await client.fleet(try request.encoded(), write: false)
      let page = try FleetDecode.notifications(data)
      guard token == notificationsToken, scopeID == activeScopeID else { return }
      notificationsRefreshing = false
      notifications = .loaded(page.notifications)
      notificationsNextCursor = page.nextCursor
      notificationsTotal = page.total
      if let unreadRequest, unreadAuthority.apply(unreadRequest, unread: page.unread) {
        lastUnreadRefresh = Date()
      }
      fleetUnsupported = false
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == notificationsToken,
                                               scopeIsActive: scopeID == activeScopeID)
      switch action {
      case .ignore:
        return
      case .restore:
        notifications = Self.restoredAfterCancellation(previousNotifications)
        notificationsRefreshing = false
        notificationsLoadingMore = false
        notificationsRefreshFailure = previousRefreshFailure
        notificationsMoreFailure = previousMoreFailure
      case .report:
        notificationsRefreshing = false
        let failure = FleetFailure.classify(error)
        if failure.isUnsupported {
          fleetUnsupported = true
          notifications = .unsupported(failure)
        } else if notifications.value != nil {
          notificationsRefreshFailure = failure
        } else {
          notifications = .failed(failure)
        }
      }
    }
  }

  func loadMoreNotifications() async {
    let gate = FleetPagingGate(hasLoadedValue: notifications.value != nil,
                               hasCursor: notificationsNextCursor != nil,
                               isRefreshing: notificationsRefreshing,
                               isLoadingMore: notificationsLoadingMore)
    guard let client, gate.canStartMore, let cursor = notificationsNextCursor else { return }
    let scopeID = activeScopeID
    let token = notificationsToken
    let unreadRequest = unreadAuthority.begin(scopeID: scopeID)
    let unreadOnly = notificationsUnreadOnly
    let previousMoreFailure = notificationsMoreFailure
    notificationsLoadingMore = true
    notificationsMoreFailure = nil
    do {
      let request = FleetRequest.notificationList(unreadOnly: unreadOnly, cursor: cursor, limit: nil)
      let data = try await client.fleet(try request.encoded(), write: false)
      let page = try FleetDecode.notifications(data)
      guard token == notificationsToken, scopeID == activeScopeID else { return }
      notificationsLoadingMore = false
      if case let .loaded(existing) = notifications {
        var merged = existing
        for item in page.notifications where !merged.contains(where: { $0.id == item.id }) {
          merged.append(item)
        }
        notifications = .loaded(merged)
      }
      notificationsNextCursor = page.nextCursor
      notificationsTotal = page.total
      if let unreadRequest {
        unreadAuthority.apply(unreadRequest, unread: page.unread)
      }
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == notificationsToken,
                                               scopeIsActive: scopeID == activeScopeID)
      guard action != .ignore else { return }
      notificationsLoadingMore = false
      notificationsMoreFailure = action == .restore ? previousMoreFailure : FleetFailure.classify(error)
    }
  }

  // Badge-only read; failures stay silent in the drawer so no screen claims a
  // count it did not receive.
  func refreshUnreadCount(force: Bool = false) async {
    if !force, let lastUnreadRefresh, Date().timeIntervalSince(lastUnreadRefresh) < 5 { return }
    guard let client else { return }
    let scopeID = activeScopeID
    guard let unreadRequest = unreadAuthority.begin(scopeID: scopeID) else { return }
    do {
      let request = FleetRequest.notificationList(unreadOnly: true, cursor: nil, limit: 1)
      let data = try await client.fleet(try request.encoded(), write: false)
      let page = try FleetDecode.notifications(data)
      guard scopeID == activeScopeID,
            unreadAuthority.apply(unreadRequest, unread: page.unread) else { return }
      lastUnreadRefresh = Date()
      fleetUnsupported = false
    } catch {
      guard scopeID == activeScopeID, unreadAuthority.acceptsFailure(unreadRequest) else { return }
      let failure = FleetFailure.classify(error)
      if failure.isUnsupported { fleetUnsupported = true }
    }
  }

  // MARK: - Result session

  func loadSession(sessionKey: String, machineId: String?, keepVisible: Bool = false) async {
    let key = SessionReadKey(machineId: machineId, sessionKey: sessionKey)
    guard let client else {
      let failure = FleetFailure(kind: .unpaired)
      modifySession(key) { if $0.base.value == nil { $0.base = .failed(failure) } }
      return
    }
    let scopeID = activeScopeID
    let token = nextReadToken()
    sessionTokens[key] = token
    let previousSession = sessions[key]
    modifySession(key) {
      $0.refreshFailure = nil
      $0.olderFailure = nil
      $0.olderLoading = false
      if keepVisible, $0.base.value != nil {
        $0.refreshing = true
      } else {
        $0.base = .loading
        $0.refreshing = false
      }
    }
    do {
      let request = FleetRequest.sessionRead(sessionKey: sessionKey, machineId: machineId, view: "turns",
                                             beforeSeq: nil, afterSeq: nil, limit: nil, maxCharsPerItem: nil)
      let data = try await client.fleet(try request.encoded(), write: false)
      let page = try FleetDecode.session(data)
      guard token == sessionTokens[key], scopeID == activeScopeID else { return }
      modifySession(key) {
        let keepOlder = keepVisible && FleetSessionOlderRetention.canRetainOlder(
          older: $0.older.map { item in FleetSessionPageAnchor(itemId: item.itemId, seq: item.seq) },
          previousBase: ($0.base.value?.items ?? []).map { item in
            FleetSessionPageAnchor(itemId: item.itemId, seq: item.seq)
          },
          refreshedBase: page.items.map { item in FleetSessionPageAnchor(itemId: item.itemId, seq: item.seq) }
        )
        $0.refreshing = false
        $0.base = .loaded(page)
        if !keepOlder {
          $0.older = []
          $0.olderHasMore = FleetSessionOlderPaging.canLoadOlder(base: page.items,
                                                                 hostHasMore: page.hasMore,
                                                                 seq: \.seq)
        }
        $0.olderFailure = nil
      }
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == sessionTokens[key],
                                               scopeIsActive: scopeID == activeScopeID)
      switch action {
      case .ignore:
        return
      case .restore:
        sessions[key] = previousSession.map { previous in
          var restored = previous
          if case .loading = restored.base { restored.base = .idle }
          restored.refreshing = false
          restored.olderLoading = false
          return restored
        }
      case .report:
        let failure = FleetFailure.classify(error)
        modifySession(key) {
          $0.refreshing = false
          if failure.isUnsupported {
            $0.base = .unsupported(failure)
          } else if $0.base.value != nil {
            $0.refreshFailure = failure
          } else {
            $0.base = .failed(failure)
          }
        }
      }
    }
  }

  func loadOlderSession(sessionKey: String, machineId: String?) async {
    let key = SessionReadKey(machineId: machineId, sessionKey: sessionKey)
    guard let client, let state = sessions[key] else { return }
    let beforeSeq = FleetSessionOlderPaging.beforeSeq(older: state.older,
                                                      base: state.base.value?.items ?? [],
                                                      seq: \.seq)
    let gate = FleetPagingGate(hasLoadedValue: state.base.value != nil,
                               hasCursor: state.olderHasMore && beforeSeq != nil,
                               isRefreshing: state.refreshing,
                               isLoadingMore: state.olderLoading)
    guard gate.canStartMore, let beforeSeq, let token = sessionTokens[key] else { return }
    let scopeID = activeScopeID
    let previousOlderFailure = state.olderFailure
    modifySession(key) { $0.olderLoading = true; $0.olderFailure = nil }
    do {
      let request = FleetRequest.sessionRead(sessionKey: sessionKey, machineId: machineId, view: "turns",
                                             beforeSeq: beforeSeq, afterSeq: nil, limit: nil, maxCharsPerItem: nil)
      let data = try await client.fleet(try request.encoded(), write: false)
      let page = try FleetDecode.session(data)
      guard token == sessionTokens[key], scopeID == activeScopeID else { return }
      modifySession(key) {
        let merged = FleetSessionOlderPaging.merge(
          older: $0.older,
          base: $0.base.value?.items ?? [],
          fetched: page.items,
          itemId: \.itemId,
          seq: \.seq,
          beforeSeq: beforeSeq,
          fetchedHasMore: page.hasMore
        )
        $0.olderLoading = false
        $0.older = merged.older
        $0.olderHasMore = merged.hasMore
        $0.olderFailure = nil
      }
    } catch {
      let action = FleetReadFailureRule.action(error: error, tokenIsCurrent: token == sessionTokens[key],
                                               scopeIsActive: scopeID == activeScopeID)
      switch action {
      case .ignore:
        return
      case .restore:
        modifySession(key) {
          $0.olderLoading = false
          $0.olderFailure = previousOlderFailure
        }
      case .report:
        modifySession(key) {
          $0.olderLoading = false
          $0.olderFailure = FleetFailure.classify(error)
        }
      }
    }
  }

  private func modifySession(_ key: SessionReadKey, _ body: (inout SessionReadState) -> Void) {
    var state = sessions[key] ?? SessionReadState()
    body(&state)
    sessions[key] = state
  }

  // MARK: - Writes

  func createSchedule(_ draft: ScheduleDraft) async -> WriteOutcome {
    let clientRequestId = Self.newClientRequestId()
    let request = FleetRequest.scheduleCreate(clientRequestId: clientRequestId, draft: draft)
    return await beginWrite(request, clientRequestId: clientRequestId)
  }

  func saveSchedule(_ schedule: FleetSchedule, draft: ScheduleDraft) async -> WriteOutcome {
    let clientRequestId = Self.newClientRequestId()
    let request = FleetRequest.scheduleUpdate(scheduleId: schedule.id, revision: schedule.revision,
                                              patch: .draft(draft), clientRequestId: clientRequestId)
    return await beginWrite(request, clientRequestId: clientRequestId)
  }

  func setScheduleState(_ schedule: FleetSchedule, state: ScheduleStateInput) async -> WriteOutcome {
    let clientRequestId = Self.newClientRequestId()
    let request = FleetRequest.scheduleUpdate(scheduleId: schedule.id, revision: schedule.revision,
                                              patch: .state(state), clientRequestId: clientRequestId)
    return await beginWrite(request, clientRequestId: clientRequestId)
  }

  func deleteSchedule(_ schedule: FleetSchedule) async -> WriteOutcome {
    let clientRequestId = Self.newClientRequestId()
    let request = FleetRequest.scheduleDelete(scheduleId: schedule.id, revision: schedule.revision,
                                              clientRequestId: clientRequestId)
    return await beginWrite(request, clientRequestId: clientRequestId)
  }

  func runSchedule(_ schedule: FleetSchedule) async -> WriteOutcome {
    let clientRequestId = Self.newClientRequestId()
    let request = FleetRequest.scheduleRun(scheduleId: schedule.id, clientRequestId: clientRequestId)
    return await beginWrite(request, clientRequestId: clientRequestId)
  }

  func stopRun(scheduleId: String, runId: String) async -> WriteOutcome {
    let clientRequestId = Self.newClientRequestId()
    let request = FleetRequest.scheduleStop(scheduleId: scheduleId, runId: runId,
                                            clientRequestId: clientRequestId)
    return await beginWrite(request, clientRequestId: clientRequestId)
  }

  func markNotificationsRead(ids: [String]) async -> WriteOutcome {
    let unique = Array(Set(ids)).sorted()
    let scopeID = activeScopeID
    let generation = writes.generation
    let limit = FleetLimits.maxNotificationIds
    // Keep the user's selection fixed even when a read refills the unread list.
    for offset in stride(from: 0, to: unique.count, by: limit) {
      guard activeScopeID == scopeID, writes.generation == generation else { return .unknown(FleetCopy.writeUnknown) }
      let request = FleetRequest.notificationRead(ids: Array(unique[offset...].prefix(limit)))
      let outcome = await beginWrite(request, clientRequestId: Self.newClientRequestId())
      guard outcome == .succeeded else { return outcome }
    }
    return .succeeded
  }

  func markAllLoadedNotificationsRead() async -> WriteOutcome {
    guard let list = notifications.value else { return .failed(FleetCopy.notificationsEmpty) }
    let ids = list.filter(\.isUnread).map(\.id)
    guard !ids.isEmpty else {
      setNotice(.success(FleetCopy.unreadOnlyEmpty), for: activeWriteScope)
      return .succeeded
    }
    return await markNotificationsRead(ids: ids)
  }

  func retryUnresolvedWrite() async -> WriteOutcome {
    guard let scopeID = activeScopeID else { return .failed(FleetCopy.writeBusy) }
    guard writes.inFlight(for: scopeID) == nil else { return .failed(FleetCopy.writeBusy) }
    guard let pending = writes.unresolved(for: scopeID) else { return .failed(FleetCopy.writeBusy) }
    guard pending.scopeID == scopeID else { return .failed(FleetCopy.writeBusy) }
    return await performWrite(pending, retry: true)
  }

  // The user checked the host manually and releases this exact unconfirmed
  // request without resending it. The outcome stays unknown, so this never
  // reports success; the notice asks the user to refresh and verify.
  @discardableResult
  func releaseUnresolvedWrite(_ pending: PendingWrite) -> Bool {
    guard let scopeID = activeScopeID,
          pending.scopeID == scopeID,
          writes.inFlight(for: scopeID) == nil,
          writes.release(pending, in: scopeID) else { return false }
    setNotice(.released(FleetCopy.writeReleasedDetail), for: scopeID)
    return true
  }

  private func beginWrite(_ request: FleetRequest, clientRequestId: String) async -> WriteOutcome {
    guard !isWriteBlocked else {
      setNotice(.failed(FleetCopy.writeBusy, code: nil), for: activeWriteScope)
      return .failed(FleetCopy.writeBusy)
    }
    guard let scopeID = activeScopeID else {
      setNotice(.failed(FleetCopy.writeBusy, code: nil), for: activeWriteScope)
      return .failed(FleetCopy.writeBusy)
    }
    let pending = PendingWrite(scopeID: scopeID, request: request, clientRequestId: clientRequestId)
    return await performWrite(pending)
  }

  private func performWrite(_ pending: PendingWrite, retry: Bool = false) async -> WriteOutcome {
    let scopeID = pending.scopeID
    guard let client else {
      let message = FleetCopy.unpairedTitle + "。" + FleetCopy.unpairedDetail
      setNotice(.failed(message, code: nil), for: scopeID)
      return .failed(message)
    }
    guard pending.scopeID == activeScopeID else {
      setNotice(.failed(FleetCopy.writeBusy, code: nil), for: activeWriteScope)
      return .failed(FleetCopy.writeBusy)
    }
    let started = retry
      ? writes.retry(pending, in: scopeID)
      : writes.start(pending, in: scopeID)
    guard started else {
      setNotice(.failed(FleetCopy.writeBusy, code: nil), for: activeWriteScope)
      return .failed(FleetCopy.writeBusy)
    }
    let generation = writes.generation
    let encoded: Data
    do {
      encoded = try pending.request.encoded()
    } catch {
      writes.settle(pending, in: scopeID, as: .failed)
      let failure = FleetFailure.classify(error)
      setNotice(.failed(failure.message, code: failure.code), for: scopeID)
      return .failed(failure.message)
    }
    let schedulesAtSend = schedulesToken
    do {
      let data = try await client.fleet(encoded, write: true)
      let result = try Self.decodeWriteResult(pending.request, data: data)
      guard writes.generation == generation else {
        // Unpair cleared every pending write while this request was in flight;
        // its late reply must not touch a later pairing's lists or notice.
        return .unknown(FleetCopy.writeUnknown)
      }
      if case let .run(run, action) = result {
        let merged = try recordRun(run, scopeID: scopeID)
        setNotice(.run(merged, action), for: scopeID)
        writes.settle(pending, in: scopeID, as: .succeeded)
        return .run(merged.status)
      }
      guard activeScopeID == scopeID else {
        // The host answered for the previous host; the newly selected scope's
        // lists and notice stay untouched. A retry success clears the previous
        // host's stale unknown notice without replaying the write.
        writes.settle(pending, in: scopeID, as: .succeeded)
        setNotice(nil, for: scopeID)
        return .succeeded
      }
      // Keep the same-host write slot occupied through applyWriteSuccess. A
      // required reload started here must not be invalidated by another write
      // on this host that would then finish without its own reload.
      let outcome = await applyWriteSuccess(pending, result: result, generation: generation,
                                            reconcileSchedule: retry || schedulesAtSend != schedulesToken)
      guard writes.generation == generation else { return .unknown(FleetCopy.writeUnknown) }
      writes.settle(pending, in: scopeID, as: .succeeded)
      return outcome
    } catch {
      guard writes.generation == generation else { return .unknown(FleetCopy.writeUnknown) }
      let failure = FleetFailure.classify(error)
      let indeterminate = failure.isIndeterminateForWrite
      if indeterminate, case let .run(observed, _) = noticeByScope[scopeID],
         let (run, action) = pending.observation(in: [observed]) {
        writes.settle(pending, in: scopeID, as: .succeeded)
        setNotice(.run(run, action), for: scopeID)
        return .run(run.status)
      }
      writes.settle(pending, in: scopeID, as: indeterminate ? .unknown : .failed)
      if indeterminate {
        setNotice(.unknown(pending, detail: failure.detail), for: scopeID)
        return .unknown(FleetCopy.writeUnknown)
      }
      setNotice(.failed(failure.message, code: failure.code), for: scopeID)
      return .failed(failure.message)
    }
  }

  private enum WriteResult {
    case schedule(FleetSchedule)
    case deleted(FleetDeleteResult)
    case run(FleetScheduleRun, FleetRunAction)
    case notifications([FleetNotification])
  }

  private static func decodeWriteResult(_ request: FleetRequest, data: Data) throws -> WriteResult {
    switch request {
    case .scheduleCreate:
      return .schedule(try FleetDecode.schedule(data))
    case let .scheduleUpdate(id, _, _, _):
      let schedule = try FleetDecode.schedule(data)
      guard schedule.id == id else { throw FleetDecodeError.invalidReply("unexpected plan update") }
      return .schedule(schedule)
    case let .scheduleDelete(id, _, _):
      let deletion = try FleetDecode.deleteResult(data)
      guard deletion.scheduleId == id else { throw FleetDecodeError.invalidReply("unexpected plan deletion") }
      return .deleted(deletion)
    case let .scheduleRun(scheduleId, clientRequestId):
      let run = try FleetDecode.run(data)
      guard run.matchesManualStart(scheduleId: scheduleId, clientRequestId: clientRequestId) else {
        throw FleetDecodeError.invalidReply("unexpected manual run")
      }
      return .run(run, .start)
    case let .scheduleStop(scheduleId, runId, _):
      let run = try FleetDecode.run(data)
      guard run.scheduleId == scheduleId, run.id == runId
      else { throw FleetDecodeError.invalidReply("unexpected stop target") }
      return .run(run, .stop)
    case .notificationRead:
      return .notifications(try FleetDecode.readNotifications(data))
    default:
      throw FleetDecodeError.invalidReply("not a write request")
    }
  }

  private func invalidateSchedulesReads() {
    schedulesToken += 1
    schedulesRefreshing = false
    schedulesLoadingMore = false
  }

  private func invalidateHistoryReads(_ scheduleId: String) {
    historyTokens[scheduleId] = nextReadToken()
    historyRefreshing.remove(scheduleId)
    historyLoadingMore.remove(scheduleId)
  }

  private func invalidateNotificationReads() {
    notificationsToken += 1
    notificationsRefreshing = false
    notificationsLoadingMore = false
  }

  // A replayed receipt proves that the write happened, not that its snapshot
  // is current. Refresh the active filter, including its count and cursor.
  private func reconcilePlanReceipt(scopeID: String, generation: Int) async -> WriteOutcome {
    await loadSchedules(keepVisible: schedules.value?.isEmpty == false)
    guard writes.generation == generation else { return .unknown(FleetCopy.writeUnknown) }
    guard activeScopeID == scopeID else {
      setNotice(nil, for: scopeID)
      return .succeeded
    }
    let unavailable = schedulesRefreshFailure != nil || schedules.failure != nil
    return succeed(unavailable ? FleetCopy.scheduleRefreshFailed : FleetCopy.scheduleWriteConfirmed, scopeID: scopeID)
  }

  private func applyWriteSuccess(_ pending: PendingWrite, result: WriteResult, generation: Int,
                                 reconcileSchedule: Bool) async -> WriteOutcome {
    let scopeID = pending.scopeID
    switch (pending.request, result) {
    case let (.scheduleCreate, .schedule(schedule)), let (.scheduleUpdate, .schedule(schedule)):
      let known = schedules.value?.first { $0.id == schedule.id }
      if reconcileSchedule || known.map({ $0.revision >= schedule.revision }) == true {
        return await reconcilePlanReceipt(scopeID: scopeID, generation: generation)
      }
      let patch: SchedulePatch?
      if case let .scheduleUpdate(_, _, change, _) = pending.request { patch = change }
      else { patch = nil }
      let needsReload = applySchedule(schedule, created: patch == nil)
      let outcome = succeed(FleetCopy.confirmedSchedule(schedule, patch: patch), scopeID: scopeID)
      if needsReload { await loadSchedules(keepVisible: schedules.value?.isEmpty == false) }
      return outcome
    case let (.scheduleDelete(id, revision, _), .deleted(deletion)):
      guard deletion.deleted else {
        setNotice(.failed(FleetCopy.scheduleNotDeleted, code: nil), for: scopeID)
        return .failed(FleetCopy.scheduleNotDeleted)
      }
      if reconcileSchedule || schedules.value?.contains(where: { $0.id == id && $0.revision > revision }) == true {
        return await reconcilePlanReceipt(scopeID: scopeID, generation: generation)
      }
      let needsReload = removeSchedule(id)
      let outcome = succeed(FleetCopy.scheduleDeleted, scopeID: scopeID)
      if needsReload { await loadSchedules(keepVisible: schedules.value?.isEmpty == false) }
      return outcome
    case let (.notificationRead(ids), .notifications(updated)):
      let needsReload = applyNotificationRead(ids: ids, updated: updated)
      if needsReload {
        await loadNotifications(keepVisible: notifications.value?.isEmpty == false)
        // An unpair during the reload cleared this write's slot; the late
        // settlement must not refresh or write an old notice into a new pairing.
        guard writes.generation == generation else { return .unknown(FleetCopy.writeUnknown) }
      }
      if activeScopeID == scopeID, !unreadAuthority.isConfirmed {
        await refreshUnreadCount(force: true)
        guard writes.generation == generation else { return .unknown(FleetCopy.writeUnknown) }
      }
      let message: String
      if activeScopeID == scopeID, unreadAuthority.isConfirmed, unreadAuthority.unread > 0 {
        message = "已标记为已读；还有 \(unreadAuthority.unread) 条未读"
      } else {
        message = "已标记为已读"
      }
      return succeed(message, scopeID: scopeID)
    default:
      setNotice(.failed(FleetCopy.invalidReply, code: nil), for: scopeID)
      return .failed(FleetCopy.invalidReply)
    }
  }

  private func succeed(_ message: String, scopeID: String? = nil) -> WriteOutcome {
    setNotice(.success(message), for: scopeID ?? activeWriteScope)
    return .succeeded
  }

  private var schedulesListState: FleetScheduleMutationPlan.ListState {
    switch schedules {
    case .idle: return .idle
    case .loading: return .loading
    case .loaded: return .loaded
    case .failed: return .failed
    case .unsupported: return .unsupported
    }
  }

  @discardableResult
  private func applySchedule(_ schedule: FleetSchedule, created: Bool) -> Bool {
    let listState = schedulesListState
    let loadedFilterMatches = schedulesLoadedFilter == scheduleFilter
    invalidateSchedulesReads()
    schedulesRefreshFailure = nil
    schedulesMoreFailure = nil
    var existing: [FleetSchedule] = []
    var index: Int?
    if case let .loaded(rows) = schedules {
      existing = rows
      index = rows.firstIndex(where: { $0.id == schedule.id })
    }
    let plan = FleetScheduleMutationPlan.make(
      listState: listState, loadedFilterMatches: loadedFilterMatches, created: created,
      existedInPage: index != nil, matchesFilter: scheduleFilter.matches(schedule.state))
    switch plan.change {
    case .replace:
      guard let index else { return true }
      var updated = existing
      updated[index] = schedule
      schedules = .loaded(updated)
      return false
    case .remove:
      guard let index else { return true }
      var updated = existing
      updated.remove(at: index)
      schedules = .loaded(updated)
      schedulesTotal = max(0, schedulesTotal + plan.totalDelta)
      return updated.isEmpty && (schedulesTotal > 0 || schedulesNextCursor != nil)
    case .insert:
      schedules = .loaded([schedule] + existing)
      schedulesTotal = max(0, schedulesTotal + plan.totalDelta)
      return false
    case .ignore:
      return false
    case .reload:
      // Idle, failed or in-flight lists, a changed filter and rows outside the
      // loaded page have no trustworthy local rows to patch; reload the host list.
      return true
    }
  }

  @discardableResult
  private func removeSchedule(_ scheduleId: String) -> Bool {
    let listState = schedulesListState
    let loadedFilterMatches = schedulesLoadedFilter == scheduleFilter
    invalidateSchedulesReads()
    schedulesRefreshFailure = nil
    schedulesMoreFailure = nil
    var needsReload = FleetScheduleMutationPlan.removalNeedsReload(
      listState: listState, loadedFilterMatches: loadedFilterMatches)
    if !needsReload, case let .loaded(existing) = schedules {
      let updated = existing.filter { $0.id != scheduleId }
      if updated.count == existing.count {
        needsReload = true
      } else {
        schedulesTotal = max(0, schedulesTotal - 1)
        schedules = .loaded(updated)
        needsReload = updated.isEmpty && (schedulesTotal > 0 || schedulesNextCursor != nil)
      }
    }
    history[scheduleId] = nil
    historyNextCursor[scheduleId] = nil
    invalidateHistoryReads(scheduleId)
    historyRefreshFailure[scheduleId] = nil
    historyMoreFailure[scheduleId] = nil
    return needsReload
  }

  private func recordRun(_ incoming: FleetScheduleRun, scopeID: String) throws -> FleetScheduleRun {
    let scheduleId = incoming.scheduleId
    let page = scopeID == activeScopeID ? history[scheduleId]?.value : nil
    let index = page?.runs.firstIndex { $0.id == incoming.id }
    let run = try mergeRun(incoming, previous: index.flatMap { page?.runs[$0] }, scopeID: scopeID)
    guard let page else { return run }
    var runs = page.runs
    if let index {
      runs[index] = run
    } else {
      runs.insert(run, at: 0)
    }
    history[scheduleId] = .loaded(FleetScheduleRunPage(runs: runs, nextCursor: page.nextCursor,
                                                       total: page.total + (index == nil ? 1 : 0)))
    return run
  }

  @discardableResult
  private func applyNotificationRead(ids: [String], updated: [FleetNotification]) -> Bool {
    let wasLoading = notifications.isLoading
    let wasUnreadOnly = notificationsUnreadOnly
    let existingIDs = Set((notifications.value ?? []).map(\.id))
    invalidateNotificationReads()
    unreadAuthority.invalidateAfterWrite()
    lastUnreadRefresh = nil
    notificationsRefreshFailure = nil
    notificationsMoreFailure = nil
    let updatedByID = Dictionary(updated.map { ($0.id, $0) }, uniquingKeysWith: { _, last in last })
    let idSet = Set(ids)
    var newlyRead = 0
    var needsReload = wasLoading
    if case let .loaded(existing) = notifications {
      var list: [FleetNotification] = []
      for item in existing {
        var current = updatedByID[item.id] ?? item
        if idSet.contains(item.id), let replacement = updatedByID[item.id] {
          current = replacement
        } else if idSet.contains(item.id), current.readAt == nil {
          // The host returned {notifications} for the ids it applied; one that is
          // absent was not reported as read, so it stays unread here.
          current = item
        }
        if item.isUnread && !current.isUnread { newlyRead += 1 }
        if wasUnreadOnly && !current.isUnread { continue }
        list.append(current)
      }
      notifications = .loaded(list)
      let appliedUnknownIDs = idSet.subtracting(existingIDs).contains { updatedByID[$0] != nil }
      if let total = FleetFilteredTotalRule.afterNotificationRead(
        current: notificationsTotal, newlyRead: newlyRead,
        unreadOnly: wasUnreadOnly, hasUnknownIDs: appliedUnknownIDs
      ) {
        notificationsTotal = total
        // New arrivals need not be reflected by the old page count or cursor.
        if wasUnreadOnly && list.isEmpty { needsReload = true }
      } else {
        needsReload = true
      }
    } else {
      needsReload = true
    }
    return needsReload
  }

  private static func newClientRequestId() -> String {
    "iphone-" + UUID().uuidString.lowercased()
  }
}
