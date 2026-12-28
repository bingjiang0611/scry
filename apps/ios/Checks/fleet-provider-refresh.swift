import Foundation
import RemoteTransport

// Drives the real FleetStore.loadProviders against a fake transport. The store
// has no SwiftUI dependency, so this runs as a plain macOS command-line check.

private final class Signal: @unchecked Sendable {
  private let lock = NSLock()
  private var waiters: [CheckedContinuation<Void, Never>] = []
  private var signaled = false

  func signal() {
    lock.lock()
    signaled = true
    let pending = waiters
    waiters = []
    lock.unlock()
    for continuation in pending { continuation.resume() }
  }

  func wait() async {
    await withCheckedContinuation { continuation in
      lock.lock()
      if signaled {
        lock.unlock()
        continuation.resume()
      } else {
        waiters.append(continuation)
        lock.unlock()
      }
    }
  }
}

final class Gate: @unchecked Sendable {
  private let enteredSignal = Signal()
  private let releaseSignal = Signal()

  func enterAndWait() async {
    enteredSignal.signal()
    await releaseSignal.wait()
  }

  func waitUntilEntered() async { await enteredSignal.wait() }
  func release() { releaseSignal.signal() }
}

final class ProviderTransport: FleetTransport, @unchecked Sendable {
  private let lock = NSLock()
  private var responses: [() async throws -> Data] = []
  private var requests: [Data] = []

  func enqueue(_ response: @escaping () async throws -> Data) {
    lock.lock()
    responses.append(response)
    lock.unlock()
  }

  func enqueueSuccess(_ data: Data) { enqueue { data } }
  func enqueueFailure(_ error: Error) { enqueue { throw error } }

  func lastRequest() -> Data? {
    lock.lock()
    defer { lock.unlock() }
    return requests.last
  }

  func manualRequestId() -> String {
    guard let data = lastRequest(),
          let request = try? JSONDecoder().decode([String: String].self, from: data),
          request["op"] == "schedule.run", let id = request["clientRequestId"], !id.isEmpty
    else { preconditionFailure("expected a manual start with a request id") }
    return id
  }

  func requestCount() -> Int {
    lock.lock()
    defer { lock.unlock() }
    return requests.count
  }

  func payloads() -> [Data] {
    lock.lock()
    defer { lock.unlock() }
    return requests
  }

  private func nextResponse(for request: Data) -> () async throws -> Data {
    lock.lock()
    defer { lock.unlock() }
    requests.append(request)
    precondition(!responses.isEmpty, "unexpected fleet request")
    return responses.removeFirst()
  }

  func fleet(_ request: Data, write: Bool) async throws -> Data {
    let respond = nextResponse(for: request)
    return try await respond()
  }
}

private func providersData(_ model: String, observedAt: Int64) -> Data {
  Data("""
  {"providers":[{"providerId":"pi","availability":"ready","models":["\(model)"]}],"observedAt":\(observedAt)}
  """.utf8)
}

private func notificationPageData(unread: Int, ids: [String], readAt: Int64? = nil) -> Data {
  let items = ids.map { id in
    let readField = readAt.map { ",\"readAt\":\($0)" } ?? ""
    return "{\"id\":\"\(id)\",\"title\":\"\(id)\"\(readField)}"
  }.joined(separator: ",")
  return Data("{\"notifications\":[\(items)],\"total\":\(ids.count),\"unread\":\(unread)}".utf8)
}

func notificationReadData(ids: [String], readAt: Int64) -> Data {
  let items = ids.map { "{\"id\":\"\($0)\",\"title\":\"\($0)\",\"readAt\":\(readAt)}" }
    .joined(separator: ",")
  return Data("{\"notifications\":[\(items)]}".utf8)
}

private func runData(_ status: FleetRunStatus, id: String = "r1", schedule: String = "s1", stop: Bool = false,
                     history: Bool = false, requestId: String = "", surface: String = "iphone",
                     trigger: String = "manual", origin: String? = "user") -> Data {
  let source = origin.map { "\"origin\":{\"kind\":\"\($0)\",\"surface\":\"\(surface)\"}," } ?? ""
  let run = """
  {"id":"\(id)","scheduleId":"\(schedule)","status":"\(status.rawValue)","trigger":"\(trigger)",
   \(source)"clientRequestId":\(requestId.isEmpty ? "null" : "\"\(requestId)\""),
   "endedAt":1234,"stopReason":\(stop ? "\"user\"" : "null"),"error":\(status == .failed ? "\"no_model_available\"" : "null")}
  """
  return Data((history ? "{\"runs\":[\(run)],\"total\":1}" : "{\"run\":\(run)}").utf8)
}

@MainActor
private func checkManualOwnership(_ schedule: FleetSchedule, _ check: (String, Bool) -> Void) async {
  let unrelated: [(String, (String) -> Data)] = [
    ("scheduled", { _ in runData(.succeeded, trigger: "scheduled", origin: "schedule") }),
    ("dependency", { runData(.succeeded, requestId: $0, trigger: "dependency") }),
    ("missingOrigin", { runData(.succeeded, requestId: $0, origin: nil) }),
    ("agent", { runData(.succeeded, requestId: $0, origin: "agent") }),
    ("desktop", { runData(.succeeded, requestId: $0, surface: "desktop") }),
    ("missingRequest", { _ in runData(.succeeded) }),
    ("otherRequest", { _ in runData(.succeeded, requestId: "other") }),
    ("otherSchedule", { runData(.succeeded, schedule: "another", requestId: $0) })
  ]
  for (name, reply) in unrelated {
    let client = ProviderTransport()
    let store = FleetStore()
    store.activate(scopeID: "manual", client: client)
    client.enqueueSuccess(runData(.running, id: "earlier", history: true))
    await store.loadHistory(scheduleId: schedule.id)
    let before = store.history[schedule.id]
    client.enqueue { reply(client.manualRequestId()) }
    let outcome = await store.runSchedule(schedule)
    let key = client.manualRequestId()
    guard case .unknown = outcome, case let .unknown(pending, _) = store.notice else {
      check("run.\(name).unrelatedReply", false)
      continue
    }
    check("run.\(name).unrelatedReply", outcome == .unknown(FleetCopy.writeUnknown) && pending.clientRequestId == key &&
          store.activeUnresolvedWrite == pending && store.history[schedule.id] == before)
    client.enqueueSuccess(runData(.failed, history: true, requestId: key))
    await store.loadHistory(scheduleId: schedule.id)
    guard case let .run(matched, .start) = store.notice else {
      check("run.\(name).recoversFailure", false)
      continue
    }
    check("run.\(name).recoversFailure", matched.status == .failed && matched.clientRequestId == key &&
          !store.isWriteBlocked && client.requestCount() == 3)
  }
}

@MainActor
private func checkStopDuringPaging(_ schedule: FleetSchedule, _ check: (String, Bool) -> Void) async {
  let store = FleetStore()
  let client = ProviderTransport()
  store.activate(scopeID: "stop-page", client: client)
  client.enqueueSuccess(Data("""
  {"runs":[{"id":"r1","scheduleId":"s1","status":"running","trigger":"manual","clientRequestId":"start-1",
            "origin":{"kind":"user","surface":"iphone"}}],"total":2,"nextCursor":"older"}
  """.utf8))
  await store.loadHistory(scheduleId: schedule.id)
  let gate = Gate()
  client.enqueue {
    await gate.enterAndWait()
    return Data("""
    {"runs":[{"id":"r1","scheduleId":"s1","status":"running","sessionKey":"result","trigger":"manual",
              "clientRequestId":"start-1","origin":{"kind":"user","surface":"iphone"}},
             {"id":"r0","scheduleId":"s1","status":"succeeded"}],"total":2}
    """.utf8)
  }
  let page = Task { await store.loadMoreHistory(scheduleId: schedule.id) }
  await gate.waitUntilEntered()
  let request = client.lastRequest().flatMap { try? JSONDecoder().decode([String: String].self, from: $0) }
  check("stop.pageInFlight", request?["op"] == "schedule.history" && request?["cursor"] == "older")
  client.enqueueSuccess(runData(.running, stop: true, requestId: "start-1"))
  let accepted = await store.stopRun(scheduleId: schedule.id, runId: "r1")
  check("stop.acceptedBeforePage", accepted == .run(.running) &&
        store.history[schedule.id]?.value?.runs.first?.stopPending == true)
  gate.release()
  await page.value
  let runs = store.history[schedule.id]?.value?.runs ?? []
  check("stop.pagePreservesProgress", runs.map(\.id) == ["r1", "r0"] && runs.first?.sessionKey == "result")
  check("stop.pageKeepsPending", runs.first?.status == .running && runs.first?.stopPending == true)
  check("stop.pageKeepsNotice", store.notice == runs.first.map { .run($0, .stop) } && runs.first?.stopReason == "user")
  client.enqueueSuccess(runData(.stopped, stop: true, history: true, requestId: "start-1"))
  await store.loadHistory(scheduleId: schedule.id, keepVisible: true)
  let ended = store.history[schedule.id]?.value?.runs.first
  check("stop.pageThenConfirmed", ended?.status == .stopped && ended?.stopPending == false &&
        ended?.confirmedStopReason == "user" && store.notice == ended.map { .run($0, .stop) })
}

@MainActor
private func checkRunOrdering(_ schedule: FleetSchedule, _ check: (String, Bool) -> Void) async {
  for action in [FleetRunAction.start, .stop] {
    let terminal: FleetRunStatus = action == .start ? .failed : .stopped
    for lost in [false, true] {
      let store = FleetStore()
      let client = ProviderTransport()
      let gate = Gate()
      store.activate(scopeID: "a", client: client)
      client.enqueue {
        let key = action == .start ? client.manualRequestId() : ""
        await gate.enterAndWait()
        if lost { throw FleetTransportError.transport("reply lost") }
        return runData(.running, stop: action == .stop, requestId: key)
      }
      let write = Task {
        if action == .start { return await store.runSchedule(schedule) }
        return await store.stopRun(scheduleId: schedule.id, runId: "r1")
      }
      await gate.waitUntilEntered()
      let key = action == .start ? client.manualRequestId() : ""
      let name = "\(action).\(lost ? "lost" : "late")"
      client.enqueueSuccess(runData(terminal, stop: action == .stop, history: true, requestId: key))
      await store.loadHistory(scheduleId: schedule.id)
      let first = store.history[schedule.id]?.value?.runs.first
      check("\(name).historyArrivedFirst", first?.status == terminal && store.writeInFlight != nil)
      gate.release()
      let outcome = await write.value
      check("\(name).returnsConfirmedTerminal", outcome == .run(terminal) && !store.isWriteBlocked &&
            client.requestCount() == 2)
      check("\(name).retainsTerminalRowAndNotice", store.history[schedule.id]?.value?.runs.first == first &&
            store.notice == first.map { .run($0, action) })
      client.enqueueSuccess(runData(.unknown, stop: action == .stop, history: true, requestId: key))
      await store.loadHistory(scheduleId: schedule.id, keepVisible: true)
      check("\(name).staleRefreshCannotReopen", store.history[schedule.id]?.value?.runs.first == first &&
            store.notice == first.map { .run($0, action) })
      client.enqueueSuccess(Data("""
      {"runs":[{"id":"other","scheduleId":"s1","status":"running"}],"total":2,"nextCursor":"page2"}
      """.utf8))
      await store.loadHistory(scheduleId: schedule.id)
      client.enqueueSuccess(runData(.running, history: true, requestId: key))
      await store.loadMoreHistory(scheduleId: schedule.id)
      check("\(name).stalePageCannotReopen", store.history[schedule.id]?.value?.runs.last == first &&
            store.notice == first.map { .run($0, action) })
    }
  }

  do {
    let store = FleetStore()
    let client = ProviderTransport()
    store.activate(scopeID: "stop-race", client: client)
    client.enqueueSuccess(runData(.running, history: true))
    await store.loadHistory(scheduleId: schedule.id)
    let gate = Gate()
    client.enqueue {
      await gate.enterAndWait()
      return runData(.running, history: true)
    }
    let refresh = Task { await store.loadHistory(scheduleId: schedule.id, keepVisible: true) }
    await gate.waitUntilEntered()
    client.enqueueSuccess(runData(.running, stop: true))
    _ = await store.stopRun(scheduleId: schedule.id, runId: "r1")
    gate.release()
    await refresh.value
    let waiting = store.history[schedule.id]?.value?.runs.first
    check("stop.staleRefreshKeepsPending", waiting?.stopPending == true && waiting?.status == .running)
    client.enqueueSuccess(runData(.succeeded, history: true))
    await store.loadHistory(scheduleId: schedule.id, keepVisible: true)
    let finished = store.history[schedule.id]?.value?.runs.first
    check("stop.finishedNaturally", finished?.stopPending == false && finished?.status == .succeeded)
  }

  let client = ProviderTransport()
  let store = FleetStore()
  store.activate(scopeID: "b", client: client)
  client.enqueueSuccess(runData(.running, history: true))
  await store.loadHistory(scheduleId: schedule.id)
  let readGate = Gate()
  client.enqueue {
    await readGate.enterAndWait()
    return runData(.stopped, stop: true, history: true)
  }
  let read = Task { await store.loadHistory(scheduleId: schedule.id, keepVisible: true) }
  await readGate.waitUntilEntered()
  client.enqueueSuccess(runData(.running, stop: true))
  let accepted = await store.stopRun(scheduleId: schedule.id, runId: "r1")
  check("stop.acceptanceBeforeTerminal", accepted == .run(.running))
  readGate.release()
  await read.value
  let last = store.history[schedule.id]?.value?.runs.first
  check("stop.delayedReadCanConfirm", last?.status == .stopped && store.notice == last.map { .run($0, .stop) })

  for cancelled in [true, false] {
    let store = FleetStore()
    let client = ProviderTransport()
    store.activate(scopeID: "initial", client: client)
    let empty = Data("{\"runs\":[],\"total\":0}".utf8)
    client.enqueueSuccess(empty)
    await store.loadHistory(scheduleId: schedule.id)
    let gate = Gate()
    client.enqueue {
      await gate.enterAndWait()
      if cancelled { throw CancellationError() }
      return empty
    }
    let refresh = Task { await store.loadHistory(scheduleId: schedule.id, keepVisible: true) }
    await gate.waitUntilEntered()
    client.enqueue { runData(.failed, requestId: client.manualRequestId()) }
    let write = await store.runSchedule(schedule)
    gate.release()
    await refresh.value
    let first = store.history[schedule.id]?.value?.runs.first
    check("run.\(cancelled ? "cancelled" : "empty")OlderReadCannotEraseTerminal",
          write == .run(.failed) && first?.status == .failed && store.notice == first.map { .run($0, .start) })
  }
}

@MainActor
private func checkRunReplies(_ check: (String, Bool) -> Void) async {
  let client = ProviderTransport()
  let store = FleetStore()
  store.activate(scopeID: "a", client: client)
  guard let schedule = try? FleetDecode.schedule(Data("""
  {"schedule":{"id":"s1","name":"日检","state":"active","revision":1,"prompt":"检查",
   "trigger":{"kind":"once","at":5000},"workspace":{"kind":"git_repo","repository":"github.com/acme/scry"},
   "models":{"preferred":{"provider":"claude","model":"sonnet"}}}}
  """.utf8)) else { return check("run.decodedSchedule", false) }
  await checkManualOwnership(schedule, check)
  await checkStopDuringPaging(schedule, check)
  await checkRunOrdering(schedule, check)
  client.enqueueSuccess(runData(.running, history: true))
  await store.loadHistory(scheduleId: schedule.id)
  let states: [(FleetRunStatus, String, Bool)] = [
    (.failed, "运行失败", true), (.unknown, "结果未知", false), (.skipped, "已跳过", true),
    (.pending, "等待运行", false), (.starting, "正在启动", false), (.running, "正在运行", false),
    (.succeeded, "运行成功", true), (.stopped, "已停止", true)
  ]
  for (status, label, terminal) in states {
    let client = ProviderTransport()
    let store = FleetStore()
    store.activate(scopeID: "states", client: client)
    client.enqueueSuccess(Data("{\"runs\":[],\"total\":0}".utf8))
    await store.loadHistory(scheduleId: schedule.id)
    client.enqueue { runData(status, requestId: client.manualRequestId()) }
    let outcome = await store.runSchedule(schedule)
    guard case let .run(run, .start) = store.notice else {
      check("run.\(status).hasRunFeedback", false)
      continue
    }
    let message = FleetPresentation.runNotice(run, action: .start, scheduleName: schedule.name)
    check("run.\(status).reportsHostVerdict", outcome == .run(status) &&
          message.title.contains(schedule.name) && message.title.contains(label))
    check("run.\(status).keepsHostRecordWithoutRetry", !store.isWriteBlocked &&
          store.history[schedule.id]?.value?.runs == [run] && run.status == status)
    check("run.\(status).onlyConfirmsTerminalEndTime",
          run.status.isTerminal == terminal && run.confirmedEndedAt == (terminal ? 1234 : nil))
  }
  client.enqueueSuccess(runData(.running, stop: true))
  let requested = await store.stopRun(scheduleId: schedule.id, runId: "r1")
  guard case let .run(waiting, .stop) = store.notice else { return check("stop.hasFeedback", false) }
  check("stop.acceptedNotConfirmed", requested == .run(.running) && !store.isWriteBlocked &&
        waiting.stopPending && waiting.confirmedStopReason == nil &&
        FleetPresentation.runNotice(waiting, action: .stop, scheduleName: nil).title.contains("尚未确认"))
  client.enqueueSuccess(runData(.stopped, schedule: "other", stop: true, history: true))
  await store.loadHistory(scheduleId: schedule.id, keepVisible: true)
  check("stop.foreignHistoryCannotSettle", store.notice == .run(waiting, .stop) &&
        store.historyRefreshFailure[schedule.id]?.kind == .invalidReply &&
        store.history[schedule.id]?.value?.runs == [waiting])
  client.enqueueSuccess(runData(.stopped, stop: true, history: true))
  await store.loadHistory(scheduleId: schedule.id, keepVisible: true)
  guard case let .run(finished, .stop) = store.notice else { return check("stop.reconciled", false) }
  check("stop.reopenReconcilesNotice", finished.status == .stopped && !finished.stopPending &&
        finished.confirmedStopReason == "user" && store.history[schedule.id]?.value?.runs == [finished])
  client.enqueueSuccess(Data("""
  {"runs":[{"id":"r1","scheduleId":"s1","status":"stopped","stopReason":"user"}],"total":2,"nextCursor":"older"}
  """.utf8))
  await store.loadHistory(scheduleId: schedule.id)
  client.enqueueSuccess(runData(.running, history: true))
  await store.loadMoreHistory(scheduleId: schedule.id)
  guard case let .run(paged, .stop) = store.notice else { return check("stop.pagingFeedback", false) }
  check("stop.duplicatePageCannotRevertNotice", paged.status == .stopped &&
        store.history[schedule.id]?.value?.runs == [paged])

  let lost = FleetStore()
  let link = ProviderTransport()
  lost.activate(scopeID: "a", client: link)
  link.enqueueFailure(FleetTransportError.transport("offline"))
  _ = await lost.runSchedule(schedule)
  guard let key = lost.activeUnresolvedWrite?.clientRequestId else { return check("run.missingReply", false) }
  link.enqueueSuccess(runData(.running, id: "from-desktop", history: true, requestId: key, surface: "desktop"))
  await lost.loadHistory(scheduleId: schedule.id)
  check("run.otherSurfaceCannotConfirm", lost.isWriteBlocked)
  link.enqueueSuccess(runData(.running, id: "another-run", history: true, requestId: "another-key"))
  await lost.loadHistory(scheduleId: schedule.id)
  check("run.otherRequestCannotConfirm", lost.isWriteBlocked &&
        lost.history[schedule.id]?.value?.runs.first?.id == "another-run")
  link.enqueueSuccess(runData(.running, history: true, requestId: key))
  await lost.loadHistory(scheduleId: schedule.id)
  check("run.reopenMatchesRequestWithoutReplaying", !lost.isWriteBlocked && link.requestCount() == 4)
  let confirmedStart = lost.notice
  let confirmedHistory = lost.history[schedule.id]
  link.enqueueSuccess(runData(.succeeded, history: true, requestId: key, trigger: "scheduled"))
  await lost.loadHistory(scheduleId: schedule.id, keepVisible: true)
  check("run.foreignTriggerCannotRewriteConfirmedNotice", lost.notice == confirmedStart &&
        lost.history[schedule.id] == confirmedHistory && lost.historyRefreshFailure[schedule.id]?.kind == .invalidReply)
  link.enqueueFailure(FleetTransportError.transport("offline"))
  _ = await lost.stopRun(scheduleId: schedule.id, runId: "r1")
  link.enqueueSuccess(runData(.running, stop: true, history: true, requestId: key))
  await lost.loadHistory(scheduleId: schedule.id)
  check("stop.unconfirmedStopKeepsOriginalRequest", lost.isWriteBlocked &&
        lost.history[schedule.id]?.value?.runs.first?.stopPending == true)
  link.enqueueSuccess(runData(.succeeded, history: true, requestId: key))
  await lost.loadHistory(scheduleId: schedule.id)
  if case let .run(actual, .stop) = lost.notice {
    check("stop.naturalCompletionIsNotStopped", !lost.isWriteBlocked && actual.status == .succeeded &&
          actual.confirmedStopReason == nil && link.requestCount() == 8)
  } else { check("stop.naturalCompletionIsNotStopped", false) }

  client.enqueueSuccess(runData(.stopped, id: "other-run"))
  let wrong = await store.stopRun(scheduleId: schedule.id, runId: "r2")
  guard case .unknown = wrong, let pending = store.activeUnresolvedWrite else {
    return check("stop.mismatchedReplyStaysUnresolved", false)
  }
  check("stop.mismatchedReplyKeepsHistory", store.history[schedule.id]?.value?.runs.first?.status == .stopped &&
        store.history[schedule.id]?.value?.runs.count == 1)
  client.enqueueFailure(FleetTransportError.host(code: "outcome_unknown"))
  let indeterminate = await store.retryUnresolvedWrite()
  check("stop.unknownHostErrorRetainsOriginalWrite", indeterminate == .unknown(FleetCopy.writeUnknown) &&
        store.activeUnresolvedWrite == pending)
  client.enqueueSuccess(runData(.unknown, id: "r2", stop: true))
  let confirmed = await store.retryUnresolvedWrite()
  guard let bytes = client.lastRequest(), let request = try? JSONDecoder().decode([String: String].self, from: bytes),
        case let .run(unknown, .stop) = store.notice else {
    return check("stop.receivedUnknownVerdict", false)
  }
  check("stop.replayUsesSameIdentity", confirmed == .run(.unknown) && !store.isWriteBlocked &&
        request["clientRequestId"] == pending.clientRequestId && request["runId"] == "r2")
  check("stop.unknownNotTerminal", unknown.confirmedEndedAt == nil && unknown.confirmedStopReason == nil &&
        unknown.stopPending && unknown.status == .unknown)

  let gate = Gate()
  client.enqueue {
    await gate.enterAndWait()
    return runData(.failed, requestId: client.manualRequestId())
  }
  let inFlight = Task { await store.runSchedule(schedule) }
  await gate.waitUntilEntered()
  store.activate(scopeID: "b", client: ProviderTransport())
  gate.release()
  let reply = await inFlight.value
  check("run.hostSwitchDoesNotLeak", reply == .run(.failed) && store.notice == nil && store.history.isEmpty)
  store.activate(scopeID: "a", client: client)
  guard case let .run(original, .start) = store.notice else { return check("run.originalHostFeedback", false) }
  check("run.originalHostKeepsActualFailure", original.status == .failed && original.error == "no_model_available")
}

@main
struct FleetProviderRefreshChecks {
  @MainActor static func main() async {
    var failures = 0
    func check(_ name: String, _ passed: Bool) {
      print("\(passed ? "PASS" : "FAIL") \(name)")
      if !passed { failures += 1 }
    }

    check("Rotom is independently selectable", FleetLimits.providerIds.contains("rotom") &&
          FleetPresentation.providerLabel("rotom") == "Rotom" && FleetPresentation.providerLabel("pi") == "Pi")
    let unsupported = FleetFailure.classify(FleetTransportError.host(code: "model_permission_unsupported"))
    check("schedule.unsupportedPermissionExplained",
          unsupported.message.contains("请更换首选模型或备用模型") && !unsupported.allowsRetry && !unsupported.isIndeterminateForWrite)
    let transport = ProviderTransport()
    let store = FleetStore()
    store.activate(scopeID: "scope-a", client: transport)

    // Initial load populates the per-machine list.
    transport.enqueueSuccess(providersData("m1", observedAt: 1))
    await store.loadProviders(machineId: "mac1")
    check("initial.loaded",
          store.providers["mac1"]?.value?.providers.first?.models == ["m1"] &&
          store.providersRefreshFailure["mac1"] == nil)

    // A transient refresh failure keeps the loaded list and records the visible retry.
    transport.enqueueFailure(FleetTransportError.transport("offline"))
    await store.loadProviders(machineId: "mac1", refresh: true)
    check("transient.retainsLoadedList",
          store.providers["mac1"]?.value?.providers.first?.models == ["m1"])
    check("transient.recordsRefreshFailure",
          store.providersRefreshFailure["mac1"] == FleetFailure(kind: .offline, detail: "offline"))
    if let request = transport.lastRequest(),
       let object = try? JSONSerialization.jsonObject(with: request) as? [String: Any] {
      check("transient.retryRequestsHostRefresh", object["refresh"] as? Bool == true)
    } else {
      check("transient.retryRequestsHostRefresh", false)
    }

    // Retaining or clearing one machine never changes another machine's state.
    transport.enqueueSuccess(providersData("other", observedAt: 2))
    await store.loadProviders(machineId: "mac2")
    check("machines.keepIndependentEntries",
          store.providers["mac1"]?.value?.providers.first?.models == ["m1"] &&
          store.providersRefreshFailure["mac1"] != nil &&
          store.providers["mac2"]?.value?.providers.first?.models == ["other"] &&
          store.providersRefreshFailure["mac2"] == nil)

    // A successful retry replaces the list and clears the failure.
    transport.enqueueSuccess(providersData("m2", observedAt: 3))
    await store.loadProviders(machineId: "mac1", refresh: true)
    check("success.updatesListAndClearsFailure",
          store.providers["mac1"]?.value?.providers.first?.models == ["m2"] &&
          store.providersRefreshFailure["mac1"] == nil)

    // A first load failure still fails without inventing a cached list.
    transport.enqueueFailure(FleetTransportError.transport("offline"))
    await store.loadProviders(machineId: "mac3")
    check("firstFailure.stillFails",
          store.providers["mac3"]?.failure?.kind == .offline &&
          store.providers["mac3"]?.value == nil &&
          store.providersRefreshFailure["mac3"] == nil)

    // Authorization loss drops the cached list instead of keeping it visible.
    transport.enqueueFailure(FleetTransportError.host(code: "device_not_authorized"))
    await store.loadProviders(machineId: "mac1")
    check("authorization.dropsCache",
          store.providers["mac1"]?.failure?.kind == .host(code: "device_not_authorized") &&
          store.providers["mac1"]?.value == nil &&
          store.providersRefreshFailure["mac1"] == nil)
    check("copy.authorizationExplainsRepair",
          FleetFailure(kind: .host(code: "unauthorized")).message == "访问授权已失效，请重新配对。")
    check("copy.wrongTargetExplainsMachine",
          FleetFailure(kind: .host(code: "unpaired")).message == "所选机器不可用或不存在，请刷新机器列表。")

    // A host-side unauthorized refusal is treated the same way as lost pairing.
    transport.enqueueSuccess(providersData("m1", observedAt: 4))
    await store.loadProviders(machineId: "mac1")
    transport.enqueueFailure(FleetTransportError.host(code: "unauthorized"))
    await store.loadProviders(machineId: "mac1")
    check("unauthorized.dropsCache",
          store.providers["mac1"]?.failure?.kind == .host(code: "unauthorized") &&
          store.providers["mac1"]?.value == nil &&
          store.providersRefreshFailure["mac1"] == nil)

    // Unsupported hosts drop the cache and show unsupported rather than stale data.
    transport.enqueueSuccess(providersData("m1", observedAt: 4))
    await store.loadProviders(machineId: "mac1")
    transport.enqueueFailure(FleetTransportError.host(code: "fleet_unsupported"))
    await store.loadProviders(machineId: "mac1")
    check("unsupported.dropsCache",
          store.providers["mac1"]?.isUnsupported == true &&
          store.providers["mac1"]?.value == nil &&
          store.providersRefreshFailure["mac1"] == nil)

    // A reply for an unusable or wrong target drops the cache too.
    transport.enqueueSuccess(providersData("m1", observedAt: 5))
    await store.loadProviders(machineId: "mac1")
    transport.enqueueFailure(FleetTransportError.host(code: "machine_unavailable"))
    await store.loadProviders(machineId: "mac1")
    check("wrongTarget.dropsCache",
          store.providers["mac1"]?.failure?.kind == .host(code: "machine_unavailable") &&
          store.providers["mac1"]?.value == nil &&
          store.providersRefreshFailure["mac1"] == nil)

    // A lost local pairing drops the cache.
    transport.enqueueSuccess(providersData("m1", observedAt: 6))
    await store.loadProviders(machineId: "mac1")
    transport.enqueueFailure(FleetTransportError.notPaired)
    await store.loadProviders(machineId: "mac1")
    check("unpaired.dropsCache",
          store.providers["mac1"]?.failure?.kind == .unpaired &&
          store.providers["mac1"]?.value == nil &&
          store.providersRefreshFailure["mac1"] == nil)

    // Cancellation restores the loaded list and any previous refresh failure.
    transport.enqueueSuccess(providersData("m1", observedAt: 7))
    await store.loadProviders(machineId: "mac1")
    transport.enqueueFailure(FleetTransportError.transport("offline"))
    await store.loadProviders(machineId: "mac1")
    let cancellationGate = Gate()
    transport.enqueue {
      await cancellationGate.enterAndWait()
      throw FleetTransportError.transport("cancelled")
    }
    let cancelled = Task { await store.loadProviders(machineId: "mac1") }
    await cancellationGate.waitUntilEntered()
    cancelled.cancel()
    cancellationGate.release()
    await cancelled.value
    check("cancellation.restoresExistingState",
          store.providers["mac1"]?.value?.providers.first?.models == ["m1"] &&
          store.providersRefreshFailure["mac1"] == FleetFailure(kind: .offline, detail: "offline"))

    // Cancelling a first load must not turn it into a failure either.
    let firstLoadGate = Gate()
    transport.enqueue {
      await firstLoadGate.enterAndWait()
      throw FleetTransportError.transport("cancelled first load")
    }
    let firstLoad = Task { await store.loadProviders(machineId: "mac4") }
    await firstLoadGate.waitUntilEntered()
    firstLoad.cancel()
    firstLoadGate.release()
    await firstLoad.value
    check("cancellation.firstLoadDoesNotBecomeFailure",
          store.providers["mac4"]?.failure == nil &&
          store.providers["mac4"]?.value == nil &&
          store.providersRefreshFailure["mac4"] == nil)

    // A stale failure from an older request cannot replace a newer successful reply.
    transport.enqueueSuccess(providersData("m3", observedAt: 8))
    await store.loadProviders(machineId: "mac1")
    let staleGate = Gate()
    transport.enqueue {
      await staleGate.enterAndWait()
      throw FleetTransportError.transport("stale failure")
    }
    let stale = Task { await store.loadProviders(machineId: "mac1") }
    await staleGate.waitUntilEntered()
    transport.enqueueSuccess(providersData("m4", observedAt: 9))
    await store.loadProviders(machineId: "mac1")
    staleGate.release()
    await stale.value
    check("stale.failureDoesNotOverwriteNewerSuccess",
          store.providers["mac1"]?.value?.providers.first?.models == ["m4"] &&
          store.providersRefreshFailure["mac1"] == nil)

    // A stale success from an older request cannot clear a newer failure.
    let staleSuccessGate = Gate()
    transport.enqueue {
      await staleSuccessGate.enterAndWait()
      return providersData("stale", observedAt: 10)
    }
    let staleSuccess = Task { await store.loadProviders(machineId: "mac1") }
    await staleSuccessGate.waitUntilEntered()
    transport.enqueueFailure(FleetTransportError.transport("newer failure"))
    await store.loadProviders(machineId: "mac1")
    staleSuccessGate.release()
    await staleSuccess.value
    check("stale.successDoesNotClearNewerFailure",
          store.providers["mac1"]?.value?.providers.first?.models == ["m4"] &&
          store.providersRefreshFailure["mac1"] == FleetFailure(kind: .offline, detail: "newer failure"))

    // Switching scope clears cached providers and ignores the old scope's late reply.
    let scopeGate = Gate()
    transport.enqueueSuccess(providersData("m4", observedAt: 11))
    await store.loadProviders(machineId: "mac1")
    transport.enqueue {
      await scopeGate.enterAndWait()
      throw FleetTransportError.transport("late old scope")
    }
    let oldScope = Task { await store.loadProviders(machineId: "mac1") }
    await scopeGate.waitUntilEntered()
    let nextTransport = ProviderTransport()
    store.activate(scopeID: "scope-b", client: nextTransport)
    scopeGate.release()
    await oldScope.value
    check("scopeSwitch.clearsProvidersAndIgnoresLateReply",
          store.providers.isEmpty && store.providersRefreshFailure.isEmpty)

    // Unpair clears every cached machine and failure.
    nextTransport.enqueueSuccess(providersData("m5", observedAt: 11))
    await store.loadProviders(machineId: "mac9")
    nextTransport.enqueueFailure(FleetTransportError.transport("offline"))
    await store.loadProviders(machineId: "mac9")
    check("unpair.precondition",
          store.providers["mac9"]?.value != nil && store.providersRefreshFailure["mac9"] != nil)
    store.resetForUnpair()
    check("unpair.clearsProvidersAndFailures",
          store.providers.isEmpty && store.providersRefreshFailure.isEmpty)

    // Unread counts order successful responses per scope: a later badge
    // failure must not suppress an earlier list success.
    let unreadTransport = ProviderTransport()
    let unreadStore = FleetStore()
    unreadStore.activate(scopeID: "scope-unread", client: unreadTransport)
    let listGate = Gate()
    unreadTransport.enqueue {
      await listGate.enterAndWait()
      return notificationPageData(unread: 3, ids: ["n1"])
    }
    unreadTransport.enqueueFailure(FleetTransportError.transport("badge offline"))
    let listTask = Task { await unreadStore.loadNotifications() }
    await listGate.waitUntilEntered()
    await unreadStore.refreshUnreadCount(force: true)
    listGate.release()
    await listTask.value
    check("unread.laterBadgeFailureKeepsListSuccess",
          unreadStore.notifications.value?.count == 1 &&
          unreadStore.confirmedUnread == 3)

    // A badge read that already sees the host's post-write count (2) must not
    // be decremented again when mark-read settles; the fresh host query agrees.
    let markReadTransport = ProviderTransport()
    let markReadStore = FleetStore()
    markReadStore.activate(scopeID: "scope-mark", client: markReadTransport)
    markReadTransport.enqueueSuccess(notificationPageData(unread: 4, ids: ["n1", "n2"]))
    await markReadStore.loadNotifications()
    let markReadGate = Gate()
    markReadTransport.enqueue {
      await markReadGate.enterAndWait()
      return notificationReadData(ids: ["n1", "n2"], readAt: 100)
    }
    let markReadTask = Task { await markReadStore.markNotificationsRead(ids: ["n1", "n2"]) }
    await markReadGate.waitUntilEntered()
    markReadTransport.enqueueSuccess(notificationPageData(unread: 2, ids: []))
    await markReadStore.refreshUnreadCount(force: true)
    check("unread.badgeSeesHostCountBeforeMarkReadReturns",
          markReadStore.confirmedUnread == 2)
    markReadTransport.enqueueSuccess(notificationPageData(unread: 2, ids: []))
    markReadGate.release()
    let markReadOutcome = await markReadTask.value
    check("unread.markReadKeepsHostCountAndReportsConfirmedRemainder",
          markReadOutcome == .succeeded &&
          markReadStore.confirmedUnread == 2 &&
          markReadStore.notice == .success("已标记为已读；还有 2 条未读") &&
          markReadStore.notifications.value?.allSatisfy { !$0.isUnread } == true)
    if let last = markReadTransport.lastRequest(),
       let object = try? JSONSerialization.jsonObject(with: last) as? [String: Any] {
      check("unread.markReadRefetchesAuthoritativeCount",
            object["op"] as? String == "notification.list" &&
            object["unreadOnly"] as? Bool == true)
    } else {
      check("unread.markReadRefetchesAuthoritativeCount", false)
    }

    // When the post-write unread query fails, the pure authority retains the
    // stale host count while the UI-facing confirmedUnread becomes nil and the
    // notice must not claim an exact remaining number.
    let failedRefreshTransport = ProviderTransport()
    let failedRefreshStore = FleetStore()
    failedRefreshStore.activate(scopeID: "scope-mark-fail", client: failedRefreshTransport)
    failedRefreshTransport.enqueueSuccess(notificationPageData(unread: 4, ids: ["n1", "n2"]))
    await failedRefreshStore.loadNotifications()
    let failedWriteGate = Gate()
    failedRefreshTransport.enqueue {
      await failedWriteGate.enterAndWait()
      return notificationReadData(ids: ["n1", "n2"], readAt: 100)
    }
    let failedWriteTask = Task { await failedRefreshStore.markNotificationsRead(ids: ["n1", "n2"]) }
    await failedWriteGate.waitUntilEntered()
    failedRefreshTransport.enqueueSuccess(notificationPageData(unread: 2, ids: []))
    await failedRefreshStore.refreshUnreadCount(force: true)
    failedRefreshTransport.enqueueFailure(FleetTransportError.transport("fresh unread offline"))
    failedWriteGate.release()
    let failedWriteOutcome = await failedWriteTask.value
    check("unread.markReadFailureKeepsCountWithoutClaimingRemainder",
          failedWriteOutcome == .succeeded &&
          failedRefreshStore.confirmedUnread == nil &&
          failedRefreshStore.notice == .success("已标记为已读"))

    // A new confirmed snapshot (including a real zero) makes the UI count
    // reportable again, distinct from the unknown state after the failure.
    failedRefreshTransport.enqueueSuccess(notificationPageData(unread: 0, ids: []))
    await failedRefreshStore.refreshUnreadCount(force: true)
    check("unread.failedRefreshRecoversConfirmedZero",
          failedRefreshStore.confirmedUnread == 0 &&
          failedRefreshStore.notice == .success("已标记为已读"))
    check("copy.unreadUnknownDistinctFromConfirmedZero",
          FleetCopy.unreadUnavailable == "未读数暂不可用，请刷新" &&
          FleetCopy.unreadSummary(0) == "0 条未读")

    // A write whose success settles while the user has already switched scopes
    // must not write its success notice onto the newly active scope.
    let switchedTransport = ProviderTransport()
    let switchedStore = FleetStore()
    switchedStore.activate(scopeID: "scope-write-a", client: switchedTransport)
    switchedTransport.enqueueSuccess(notificationPageData(unread: 4, ids: ["a1"]))
    await switchedStore.loadNotifications()
    switchedTransport.enqueueSuccess(notificationReadData(ids: ["a1"], readAt: 100))
    let settledBadgeGate = Gate()
    switchedTransport.enqueue {
      await settledBadgeGate.enterAndWait()
      return notificationPageData(unread: 3, ids: [])
    }
    let switchedWrite = Task { await switchedStore.markNotificationsRead(ids: ["a1"]) }
    await settledBadgeGate.waitUntilEntered()
    let otherTransport = ProviderTransport()
    switchedStore.activate(scopeID: "scope-write-b", client: otherTransport)
    otherTransport.enqueueFailure(FleetTransportError.host(code: "invalid_request"))
    _ = await switchedStore.markNotificationsRead(ids: ["b1"])
    settledBadgeGate.release()
    let switchedOutcome = await switchedWrite.value
    var otherNoticeCode: String?
    if case let .failed(_, code) = switchedStore.notice { otherNoticeCode = code }
    check("notice.scopeSwitchDuringSettlementKeepsOtherScopeNotice",
          switchedOutcome == .succeeded &&
          switchedStore.activeScopeID == "scope-write-b" &&
          switchedStore.confirmedUnread == nil &&
          otherNoticeCode == "invalid_request")

    // Unpairing and re-activating the same scope while the post-write unread
    // query is in flight must drop the old settlement: no notice on the new
    // pairing and no requests sent through its transport.
    let rebindTransport = ProviderTransport()
    let rebindStore = FleetStore()
    rebindStore.activate(scopeID: "scope-rebind", client: rebindTransport)
    rebindTransport.enqueueSuccess(notificationPageData(unread: 4, ids: ["a1"]))
    await rebindStore.loadNotifications()
    rebindTransport.enqueueSuccess(notificationReadData(ids: ["a1"], readAt: 100))
    let rebindGate = Gate()
    rebindTransport.enqueue {
      await rebindGate.enterAndWait()
      return notificationPageData(unread: 3, ids: [])
    }
    let rebindWrite = Task { await rebindStore.markNotificationsRead(ids: ["a1"]) }
    await rebindGate.waitUntilEntered()
    rebindStore.resetForUnpair()
    let rebindNewTransport = ProviderTransport()
    rebindStore.activate(scopeID: "scope-rebind", client: rebindNewTransport)
    rebindGate.release()
    let rebindOutcome = await rebindWrite.value
    check("notice.unpairRebindDropsLateUnreadSettlement",
          rebindOutcome == .unknown(FleetCopy.writeUnknown) &&
          rebindStore.activeScopeID == "scope-rebind" &&
          rebindStore.notice == nil &&
          rebindStore.confirmedUnread == nil &&
          rebindNewTransport.requestCount() == 0)

    // The generation guard after a pending reload must run before the
    // post-write unread refresh, so a new pairing gets neither an extra request
    // nor the old success notice.
    let rebindReloadTransport = ProviderTransport()
    let rebindReloadStore = FleetStore()
    rebindReloadStore.activate(scopeID: "scope-rebind-reload", client: rebindReloadTransport)
    rebindReloadTransport.enqueueSuccess(notificationReadData(ids: ["a1"], readAt: 100))
    let rebindReloadGate = Gate()
    rebindReloadTransport.enqueue {
      await rebindReloadGate.enterAndWait()
      return notificationPageData(unread: 0, ids: [])
    }
    let rebindReloadWrite = Task { await rebindReloadStore.markNotificationsRead(ids: ["a1"]) }
    await rebindReloadGate.waitUntilEntered()
    rebindReloadStore.resetForUnpair()
    let rebindReloadNewTransport = ProviderTransport()
    rebindReloadNewTransport.enqueueFailure(FleetTransportError.transport("unexpected rebind refresh"))
    rebindReloadStore.activate(scopeID: "scope-rebind-reload", client: rebindReloadNewTransport)
    rebindReloadGate.release()
    let rebindReloadOutcome = await rebindReloadWrite.value
    check("notice.unpairRebindDuringReloadSkipsExtraRefreshAndNotice",
          rebindReloadOutcome == .unknown(FleetCopy.writeUnknown) &&
          rebindReloadStore.notice == nil &&
          rebindReloadStore.confirmedUnread == nil &&
          rebindReloadNewTransport.requestCount() == 0)

    await checkRunReplies(check)
    await checkFleetWriteReceipts(check)
    print("Fleet provider refresh checks: \(failures == 0 ? "all passed" : "\(failures) failed")")
    exit(failures == 0 ? 0 : 1)
  }
}
