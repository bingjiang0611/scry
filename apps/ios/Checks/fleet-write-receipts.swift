import Foundation

private func row(_ revision: Int, _ state: ScheduleState, id: String = "s1") -> String {
  """
  {"id":"\(id)","name":"日检","state":"\(state.rawValue)","revision":\(revision),"prompt":"检查",
   "trigger":{"kind":"once","at":5000},"workspace":{"kind":"git_repo","repository":"github.com/acme/scry"},
   "models":{"preferred":{"provider":"claude","model":"sonnet"}}}
  """
}

private func receipt(_ plan: String) -> Data {
  Data("{\"schedule\":\(plan)}".utf8)
}

private func page(_ plans: [String], more: Bool = false) -> Data {
  let cursor = more ? ",\"nextCursor\":\"next\"" : ""
  return Data("{\"schedules\":[\(plans.joined(separator: ","))],\"total\":\(plans.count + (more ? 1 : 0))\(cursor)}".utf8)
}

private func notices(_ ids: [String], total: Int, more: Bool = false) -> Data {
  let cursor = more ? ",\"nextCursor\":\"next\"" : ""
  let list = ids.map { "{\"id\":\"\($0)\",\"title\":\"\($0)\"}" }.joined(separator: ",")
  return Data("{\"notifications\":[\(list)],\"unread\":\(total),\"total\":\(total)\(cursor)}".utf8)
}

@MainActor
func checkFleetWriteReceipts(_ check: (String, Bool) -> Void) async {
  let initial = row(1, .active)
  let paused = row(2, .paused)
  let active = row(3, .active)
  let deleted = Data(#"{"deleted":true,"scheduleId":"s1"}"#.utf8)
  guard let schedule = try? FleetDecode.schedule(receipt(initial)) else {
    return check("receipt.validFixture", false)
  }
  func make() -> (FleetStore, ProviderTransport) {
    let store = FleetStore()
    let client = ProviderTransport()
    store.activate(scopeID: "a", client: client)
    return (store, client)
  }
  for op in ["pause", "pauseOffline", "create", "edit", "delete"] {
    let (store, client) = make()
    client.enqueueSuccess(page(op == "create" ? [] : [initial]))
    await store.loadSchedules()
    client.enqueueFailure(FleetTransportError.transport("reply-lost"))
    switch op {
    case "create": _ = await store.createSchedule(schedule.draft)
    case "delete": _ = await store.deleteSchedule(schedule)
    case "edit": _ = await store.saveSchedule(schedule, draft: schedule.draft)
    default: _ = await store.setScheduleState(schedule, state: .paused)
    }
    let firstWrite = client.lastRequest()
    let latest = page(op == "create" ? [] : [active])
    client.enqueueSuccess(latest)
    await store.loadSchedules(keepVisible: true)
    let beforeReplay = store.schedules.value
    client.enqueueSuccess(op == "delete" ? deleted : receipt(op == "create" ? initial : paused))
    if op == "pauseOffline" { client.enqueueFailure(FleetTransportError.transport("offline")) }
    else { client.enqueueSuccess(latest) }
    let outcome = await store.retryUnresolvedWrite()
    let requests = client.payloads()
    check("receipt.\(op).acknowledgesSameWrite", outcome == .succeeded && !store.isWriteBlocked &&
          requests.count >= 4 && requests[3] == firstWrite)
    check("receipt.\(op).neverRollsBack", store.schedules.value == beforeReplay &&
          store.schedulesTotal == beforeReplay?.count)
    check("receipt.\(op).readsCurrentState", requests.count == 5 && requests.last == requests.first &&
          (op == "pauseOffline") == (store.schedulesRefreshFailure != nil))
    if case let .success(message) = store.notice {
      check("receipt.\(op).noStaleVerdict", !["已暂停", "已恢复", "已删除", "已创建", "已保存"].contains(where: message.contains))
    } else { check("receipt.\(op).noStaleVerdict", false) }
  }

  for deleting in [false, true] {
    let (store, client) = make()
    store.scheduleFilter = .active
    client.enqueueSuccess(page([initial], more: true))
    await store.loadSchedules()
    client.enqueueSuccess(deleting ? deleted : receipt(paused))
    client.enqueueSuccess(page([row(1, .active, id: "s2")]))
    if deleting { _ = await store.deleteSchedule(schedule) }
    else { _ = await store.setScheduleState(schedule, state: .paused) }
    check("receipt.\(deleting ? "delete" : "pause").refillsFilteredPage",
          store.schedules.value?.map(\.id) == ["s2"] && store.schedulesTotal == 1 && store.schedulesNextCursor == nil)
  }

  for deleting in [false, true] {
    let (store, client) = make()
    client.enqueueSuccess(page([initial]))
    await store.loadSchedules()
    client.enqueueSuccess(deleting ? Data(#"{"deleted":true,"scheduleId":"other"}"#.utf8) : receipt(row(2, .paused, id: "other")))
    client.enqueueSuccess(page([initial]))
    let result = deleting ? await store.deleteSchedule(schedule) : await store.setScheduleState(schedule, state: .paused)
    check("receipt.\(deleting ? "delete" : "update").wrongTargetStaysUnknown",
          result == .unknown(FleetCopy.writeUnknown) && store.isWriteBlocked && store.schedules.value == [schedule])
  }

  for creating in [false, true] {
    let (store, client) = make()
    client.enqueueSuccess(page(creating ? [] : [paused]))
    await store.loadSchedules()
    let prior = store.schedules.value?.first ?? schedule
    client.enqueueSuccess(receipt(row(creating ? 1 : 3, .completed)))
    if creating { _ = await store.createSchedule(prior.draft) }
    else { _ = await store.setScheduleState(prior, state: .active) }
    let key = "receipt.\(creating ? "create" : "resume").expiredOnce"
    guard case let .success(message) = store.notice else { check(key, false); continue }
    check(key, store.schedules.value?.first?.state == .completed &&
          message.contains("已结束") && !message.contains("已恢复") && !message.contains("运行成功"))
  }

  let (store, client) = make()
  client.enqueueSuccess(page([initial]))
  await store.loadSchedules()
  let gate = Gate()
  client.enqueue { await gate.enterAndWait(); return receipt(paused) }
  let action = Task { await store.setScheduleState(schedule, state: .paused) }
  await gate.waitUntilEntered()
  client.enqueueSuccess(page([active]))
  await store.loadSchedules(keepVisible: true)
  client.enqueueSuccess(page([active]))
  gate.release()
  _ = await action.value
  check("receipt.lateWriteCannotUndoRefresh", store.schedules.value?.first?.revision == 3 &&
        store.schedules.value?.first?.state == .active)
  await checkPlanReconciliation(schedule, check)
  await checkPlacementContext(schedule.draft, check)
  await checkNotificationPages(check)
}

@MainActor
private func checkPlanReconciliation(_ schedule: FleetSchedule, _ check: (String, Bool) -> Void) async {
  for change in ["completed", "switch", "unpair"] {
    let store = FleetStore()
    let client = ProviderTransport()
    store.activate(scopeID: "original", client: client)
    client.enqueueSuccess(page([row(2, .completed)]))
    await store.loadSchedules()
    client.enqueueFailure(FleetTransportError.transport("lost"))
    _ = await store.setScheduleState(schedule, state: .active)
    let original = client.lastRequest()
    client.enqueueSuccess(receipt(row(2, .active)))
    let gate = Gate()
    client.enqueue { await gate.enterAndWait(); return page([row(2, .completed)]) }
    let retry = Task { await store.retryUnresolvedWrite() }
    await gate.waitUntilEntered()
    check("receipt.\(change).neverPresentsReplayedSnapshot",
          store.isWriteBlocked && store.schedules.value?.first?.state == .completed &&
          client.payloads()[2] == original)
    let other = ProviderTransport()
    if change == "switch" { store.activate(scopeID: "other", client: other) }
    if change == "unpair" {
      store.resetForUnpair()
      store.activate(scopeID: "original", client: other)
    }
    gate.release()
    let outcome = await retry.value
    if change == "completed" {
      check("receipt.sameRevisionKeepsCompletion", store.schedules.value?.first?.state == .completed &&
            outcome == .succeeded && !store.isWriteBlocked)
    } else {
      check("receipt.\(change).lateReadStaysScoped",
            store.schedules.value == nil && store.notice == nil && !store.isWriteBlocked &&
            other.requestCount() == 0 && outcome == (change == "switch" ? .succeeded : .unknown(FleetCopy.writeUnknown)))
    }
  }
}

@MainActor
private func checkPlacementContext(_ draft: ScheduleDraft, _ check: (String, Bool) -> Void) async {
  let store = FleetStore()
  let client = ProviderTransport()
  store.activate(scopeID: "a", client: client)
  let editor = UUID()
  let original = FleetStore.PlacementCheck(editorID: editor, draft: draft)
  let nextEditor = FleetStore.PlacementCheck(editorID: UUID(), draft: draft)
  var revised = draft
  revised.models.preferred.model = "different-model"
  let changed = FleetStore.PlacementCheck(editorID: editor, draft: revised)
  let gate = Gate()
  client.enqueue { await gate.enterAndWait(); return Data(#"{"selection":null,"rejected":[]}"#.utf8) }
  let slow = Task { await store.probePlacement(original) }
  await gate.waitUntilEntered()
  check("placement.loadingOnlyInCurrentEditor", store.placementResult(for: original).isLoading &&
        store.placementResult(for: nextEditor) == .idle && store.placementResult(for: changed) == .idle)
  client.enqueueFailure(FleetTransportError.transport("offline"))
  await store.probePlacement(changed)
  gate.release()
  await slow.value
  check("placement.lateReplyCannotReplaceNewResult", store.placementResult(for: changed).failure?.kind == .offline &&
        store.placementResult(for: original) == .idle)
  client.enqueueSuccess(Data(#"{"selection":null,"rejected":[]}"#.utf8))
  await store.probePlacement(original)
  revised = draft
  revised.placement = .fixed(machineIds: ["other"])
  let moved = FleetStore.PlacementCheck(editorID: editor, draft: revised)
  revised = draft
  revised.workspace = .machinePaths(paths: ["mac1":"/tmp/demo"], branch: nil)
  let otherPath = FleetStore.PlacementCheck(editorID: editor, draft: revised)
  check("placement.resultMatchesSelection", store.placementResult(for: original).value != nil &&
        [changed, moved, otherPath, nextEditor].allSatisfy { store.placementResult(for: $0) == .idle } &&
        store.placementResult(for: nil) == .idle)
  store.activate(scopeID: "b", client: client)
  check("placement.switchClearsResult", store.placementResult(for: original) == .idle)
}

@MainActor
private func checkNotificationPages(_ check: (String, Bool) -> Void) async {
  let ids = (1...101).map { String(format: "n%03d", $0) }
  let first = Array(ids.prefix(50))
  let rest = Array(ids[50..<100])
  let client = ProviderTransport()
  let store = FleetStore()
  store.activate(scopeID: "n", client: client)
  store.notificationsUnreadOnly = true
  client.enqueueSuccess(notices(first, total: 51, more: true))
  await store.loadNotifications()
  client.enqueueSuccess(notificationReadData(ids: first, readAt: 10))
  client.enqueueSuccess(notices(["n051"], total: 1))
  _ = await store.markAllLoadedNotificationsRead()
  check("read.refillsUnreadPage", store.notifications.value?.map(\.id) == ["n051"] &&
        store.notificationsTotal == 1 && store.confirmedUnread == 1 && store.notificationsNextCursor == nil)

  let all = ProviderTransport()
  store.activate(scopeID: "all", client: all)
  all.enqueueSuccess(notices(first, total: 101, more: true))
  await store.loadNotifications()
  all.enqueueSuccess(notices(rest, total: 101, more: true))
  await store.loadMoreNotifications()
  all.enqueueSuccess(notices(["n101"], total: 101))
  await store.loadMoreNotifications()
  check("read.loaded101", store.notifications.value?.count == 101)
  all.enqueueSuccess(notificationReadData(ids: first + rest, readAt: 10))
  all.enqueueSuccess(notices(["n101"], total: 1))
  all.enqueueSuccess(notificationReadData(ids: ["n101"], readAt: 11))
  all.enqueueSuccess(notices([], total: 0))
  let outcome = await store.markAllLoadedNotificationsRead()
  let writes = all.payloads().compactMap { data -> [String]? in
    let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
    return value?["ids"] as? [String]
  }
  check("read.batchesOnlyOriginallyLoadedItems", outcome == .succeeded && writes == [first + rest, ["n101"]] &&
        store.confirmedUnread == 0 && store.notifications.value?.filter(\.isUnread).isEmpty == true)

  let arrivals = ProviderTransport()
  store.activate(scopeID: "arrivals", client: arrivals)
  store.notificationsUnreadOnly = true
  arrivals.enqueueSuccess(notices(first, total: 101, more: true))
  await store.loadNotifications()
  arrivals.enqueueSuccess(notices(rest, total: 101, more: true))
  await store.loadMoreNotifications()
  arrivals.enqueueSuccess(notices(["n101"], total: 101))
  await store.loadMoreNotifications()
  arrivals.enqueueSuccess(notificationReadData(ids: first + rest, readAt: 10))
  arrivals.enqueueSuccess(notices(["new"], total: 2, more: true))
  arrivals.enqueueSuccess(notificationReadData(ids: ["n101"], readAt: 12))
  arrivals.enqueueSuccess(notices(["new"], total: 1))
  _ = await store.markAllLoadedNotificationsRead()
  check("read.incomingNotificationSurvivesLastBatch",
        store.confirmedUnread == 1 && store.notificationsTotal == 1 &&
        store.notifications.value?.map(\.id) == ["new"] && store.notifications.value?.first?.isUnread == true)

  let interrupted = ProviderTransport()
  store.activate(scopeID: "interrupted", client: interrupted)
  interrupted.enqueueFailure(FleetTransportError.transport("offline"))
  let interruptedResult = await store.markNotificationsRead(ids: ids + [ids[0]])
  check("read.stopsAtUnconfirmedBatch", interruptedResult == .unknown(FleetCopy.writeUnknown) &&
        store.isWriteBlocked && interrupted.requestCount() == 1 &&
        store.activeUnresolvedWrite?.request == .notificationRead(ids: first + rest))
  let gate = Gate()
  let original = ProviderTransport()
  let other = ProviderTransport()
  store.activate(scopeID: "original", client: original)
  original.enqueue { await gate.enterAndWait(); return notificationReadData(ids: first + rest, readAt: 12) }
  let inFlight = Task { await store.markNotificationsRead(ids: ids) }
  await gate.waitUntilEntered()
  store.activate(scopeID: "other", client: other)
  gate.release()
  _ = await inFlight.value
  check("read.suppressesTailAfterHostSwitch",
        original.requestCount() == 1 && other.requestCount() == 0 && store.notice == nil)
}
