import Foundation
import RemoteTransport

@main
struct CatalogRefreshChecks {
  static func analyticsChecks() throws -> [(String, Bool)] {
    func labels(_ provider: String, _ agent: String?, _ gateway: String?) throws -> (String, String?) {
      var input = ["provider": provider, "model": "shared"]
      input["agent"] = agent
      input["gateway"] = gateway
      var data: [String: Any] = input
      data["turns"] = 1
      data["tokenKnownRows"] = 1
      let row = try JSONDecoder().decode(G0Transport.ToolPanelPayload.ModelRow.self,
        from: JSONSerialization.data(withJSONObject: data))
      return ConnectionCopy.analyticsModelLabels(row)
    }
    func costNote(_ rows: Int, estimated: Int, inferred: Int) throws -> String? {
      var data = ["turns": 2, "tokenKnownRows": 3, "costKnownRows": rows, "exactCostRows": 0,
                  "estimatedCostRows": estimated, "inferredCostRows": inferred]
      if rows > 0 { data["costUsd"] = 0 }
      let totals = try JSONDecoder().decode(G0Transport.ToolPanelPayload.Totals.self,
        from: JSONSerialization.data(withJSONObject: data))
      return ConnectionCopy.analyticsCostNote(totals)
    }
    func providerHeading(_ count: Int, truncated: Bool) throws -> String {
      // One billing provider can span several Agents on the same gateways.
      let rows: [[String: Any]] = (0..<count).map { index in
        ["provider": "openai", "agent": index.isMultiple(of: 2) ? "pi" : "rotom",
         "gateway": "gw-\(index / 2)", "turns": 1]
      }
      let panel: [String: Any] = [
        "rangeDays": 7, "status": "ready", "observedAt": 1, "fromDay": "2026-12-20", "toDay": "2026-12-26",
        "totals": ["turns": 24, "tokenKnownRows": 0, "costKnownRows": 0, "exactCostRows": 0,
                   "estimatedCostRows": 0, "inferredCostRows": 0],
        "byDay": [], "byModel": [], "byModelTruncated": !truncated,
        "byProvider": rows, "byProviderTruncated": truncated
      ]
      let analytics = try JSONDecoder().decode(G0Transport.ToolPanelPayload.Analytics.self,
        from: JSONSerialization.data(withJSONObject: panel))
      return ConnectionCopy.analyticsByProvider(analytics)
    }
    return try [
      ("analytics.providerAtCapIsNotNecessarilyTruncated", providerHeading(12, truncated: false) == "按 Provider"),
      ("analytics.providerTruncationCountsAgentRows", providerHeading(12, truncated: true) == "按 Provider · 已显示前 12 条"),
      ("analytics.providerTruncationUsesActualCount", providerHeading(2, truncated: true) == "按 Provider · 已显示前 2 条"),
      ("analytics.noCostEvidence", costNote(0, estimated: 0, inferred: 0) == nil),
      ("analytics.zeroCost", costNote(1, estimated: 0, inferred: 0) == "1 条成本记录"),
      ("analytics.mixedCosts", costNote(4, estimated: 2, inferred: 1) == "4 条成本记录 · 2 条估算 · 1 条推断"),
      ("analytics.tokenRowsAreNotTurns", ConnectionCopy.analyticsTokenCoverage(3) == "3 条记录提供了输入或输出 Token"),
      ("analytics.sameAgentAndProvider", labels("codex", "codex", nil) == ("shared", "Codex")),
      ("analytics.sameGatewayAndProvider", labels("openai", "pi", "openai") == ("shared", "Pi · OpenAI")),
      ("analytics.separateGateway", labels("openai", "rotom", "azure") == ("shared", "Rotom · azure · OpenAI")),
      ("analytics.nativeQoder", labels("qoder", "qoder", "qoder") == ("Qoder", nil)),
      ("analytics.qoderViaRotom", labels("qoder", "rotom", "qoder") == ("Qoder", "Rotom")),
      ("analytics.legacyProvider", labels("local", nil, nil) == ("shared", "Local"))
    ]
  }

  @MainActor static func recentHistoryChecks() async throws -> [(String, Bool)] {
    var checks: [(String, Bool)] = []
    let plain = G0Transport.RunHistoryTurnsPage(turns: [], offset: 0, totalTurns: 0, hasOlder: false,
      snapshot: "first", source: "indexed_archive", completeness: "complete")
    for provider in ["pi", "rotom"] {
      var reads = 0
      let network = try await RemoteRunStore.recentHistory(providerId: provider, subscribed: nil) {
        reads += 1
        return plain
      }
      checks.append(("history.\(provider).emptyBackgroundReadOnce",
        reads == 1 && network.page == plain && network.background == nil))
      let summary = G0Transport.RunHistoryBackground(source: provider, state: "working", count: 1, tasks: [], truncated: false)
      let withSummary = G0Transport.RunHistoryTurnsPage(turns: [], offset: 0, totalTurns: 0, hasOlder: false,
        snapshot: "second", source: "indexed_archive", completeness: "complete", background: summary)
      reads = 0
      let first = try await RemoteRunStore.recentHistory(providerId: provider, subscribed: plain) {
        reads += 1
        return withSummary
      }
      checks.append(("history.\(provider).supplementKeepsSubscribedPage",
        reads == 1 && first.page == plain && first.background == summary))
      reads = 0
      let complete = try await RemoteRunStore.recentHistory(providerId: provider, subscribed: withSummary) {
        reads += 1
        return plain
      }
      checks.append(("history.\(provider).inlineSummarySkipsRead",
        reads == 0 && complete.page == withSummary && complete.background == summary))
      let partial = try await RemoteRunStore.recentHistory(providerId: provider, subscribed: plain) {
        throw URLError(.timedOut)
      }
      checks.append(("history.\(provider).supplementFailureKeepsHistory", partial.page == plain && partial.background == nil))
    }
    var otherReads = 0
    _ = try await RemoteRunStore.recentHistory(providerId: "codex", subscribed: plain) {
      otherReads += 1
      return plain
    }
    checks.append(("history.noBackgroundSupportSkipsRead", otherReads == 0))
    do {
      _ = try await RemoteRunStore.recentHistory(providerId: "rotom", subscribed: nil) { throw URLError(.timedOut) }
      checks.append(("history.requiredReadFails", false))
    } catch let error as URLError {
      checks.append(("history.requiredReadFails", error.code == .timedOut))
    }
    return checks
  }

  @MainActor static func main() async {
    let directory = FileManager.default.temporaryDirectory.appendingPathComponent("scry-catalog-check-" + UUID().uuidString)
    var failures = 0
    do {
      let originalFailure = RemoteRunStore.CatalogRefreshFailure.transport("original request failure")
      var failure: RemoteRunStore.CatalogRefreshFailure? = originalFailure
      var refreshedAt: Date? = Date(timeIntervalSince1970: 123)
      var address: String? = "original.invalid"
      var paired = true
      let snapshot = CatalogRefreshDetailsSnapshot(failure: originalFailure,
        lastFullRefresh: refreshedAt, address: address, paired: paired)
      let originalID = snapshot.id
      // Model the successful background refresh and a subsequent pairing change.
      failure = nil
      refreshedAt = Date(timeIntervalSince1970: 456)
      address = nil
      paired = false
      let next = CatalogRefreshDetailsSnapshot(failure: .transport("next failure"),
        lastFullRefresh: nil, address: nil, paired: false)
      let snapshotChecks = [
        ("details.failureSurvivesBackgroundRecovery",
          failure == nil && snapshot.failure == originalFailure),
        ("details.metadataStaysWithOriginalRequest",
          snapshot.lastFullRefresh == Date(timeIntervalSince1970: 123) &&
          snapshot.address == "original.invalid" && snapshot.paired &&
          refreshedAt != snapshot.lastFullRefresh && address != snapshot.address && paired != snapshot.paired),
        ("details.presentationIdentityIsStable", snapshot.id == originalID && snapshot.id != next.id)
      ]
      let tlsChecks = [
        ("tls.outerLayerVisible", RemoteRunStore.describe(RelayTransportError.tlsHandshake(layer: .relay, detail: "fixture EOF")) == ConnectionCopy.relayTLSHandshakeFailure("fixture EOF")),
        ("tls.innerLayerVisible", RemoteRunStore.describe(RelayTransportError.tlsHandshake(layer: .host, detail: "fixture EOF")) == ConnectionCopy.hostTLSHandshakeFailure("fixture EOF")),
        ("targets.gatewayOfflineCopy", RemoteRunStore.describe(G0Transport.RunError.host(code: "execution_target_gateway_offline")) == ConnectionCopy.targetGatewayOffline),
        ("targets.unavailableCopyNotMisleading",
          RemoteRunStore.describe(G0Transport.RunError.host(code: "execution_targets_unavailable")) == ConnectionCopy.targetsUnavailable &&
          !RemoteRunStore.describe(G0Transport.RunError.host(code: "execution_targets_unavailable")).contains("请更新 Scry"))
      ]
      let suite = "ScryTargetsUnavailable.\(UUID().uuidString)"
      let defaults = UserDefaults(suiteName: suite)!
      defer { defaults.removePersistentDomain(forName: suite) }
      let connections = RemoteConnectionStore(defaults: defaults)
      let conn = RemoteConnection(relayHost: "fixture.invalid", relayPort: 443, relayTLS: "system",
        hostId: "gateway", anchorPEM: "fixture-anchor", deviceId: "phone")
      connections.save(conn)
      let legacyCoordinator = ExecutionTargetCoordinator(connections: connections,
        historyDisk: RemoteHistoryCache(directory: directory.appendingPathComponent("legacy")), defaults: defaults,
        stateDirectory: directory.appendingPathComponent("legacy-state"))
      let localSession = G0Transport.RunSessionRef(sessionId: "s1", externalSessionId: "s1", providerId: "codex", cwd: "/repo", label: "s1", ts: 1)
      legacyCoordinator.localStore.catalogFixture = RemoteRunStore.CatalogFixture(connection: conn, fetch: { _ in [localSession] })
      legacyCoordinator.targetCatalogFixture = { throw G0Transport.RunError.host(code: "execution_targets_unavailable") }
      let legacyOk = await legacyCoordinator.refreshHome()
      let targetErrorChecks = [
        ("targets.unavailableNoSidebarBanner",
          legacyOk && legacyCoordinator.discoveryIssue == nil && legacyCoordinator.homeFailure == nil &&
          !legacyCoordinator.forwardingSupported && legacyCoordinator.lastFullRefresh != nil &&
          legacyCoordinator.homeSessions.count == 1)
      ]
      let projectChecks = try await checkProjectChat(connections: connections, directory: directory.appendingPathComponent("project-screen"))
      let checks = try await RemoteRunStore.selfTestCatalogRefreshFlow(directory: directory)
        + RemoteRunStore.selfTestExecutionTargets(directory: directory.appendingPathComponent("targets"))
        + RemoteRunStore.selfTestPairingUnpair(directory: directory.appendingPathComponent("pairing"))
        + RemoteRunStore.selfTestHomeRecovery(directory: directory.appendingPathComponent("recovery"))
        + RemoteRunStore.selfTestInteractionState()
        + RemoteRunStore.selfTestModelSelection()
        + recentHistoryChecks()
        + analyticsChecks()
        + snapshotChecks + tlsChecks + targetErrorChecks + projectChecks
      for (name, passed) in checks {
        print("\(passed ? "PASS" : "FAIL") catalog.\(name)")
        if !passed { failures += 1 }
      }
      print("Catalog checks: \(checks.count), failures: \(failures)")
    } catch {
      print("FAIL catalog.unexpected: \(error)")
      failures += 1
    }
    do { try FileManager.default.removeItem(at: directory) }
    catch { print("FAIL cleanup: \(error)"); failures += 1 }
    exit(failures == 0 ? 0 : 1)
  }
}

@MainActor
private final class ProjectChatCheckSource: ProjectChatSource {
  let root = UUID().uuidString.lowercased()
  let child = UUID().uuidString.lowercased()
  var requestedRoots: [String?] = []
  var reads: [(G0Transport.ProjectChatTarget, Int?)] = []
  var error: G0Transport.RunError?
  var gate: RemoteRunStore.CatalogTestGate?
  var snapshot = "a"

  func projectChat(cwd: String, rootId: String?) async throws -> G0Transport.ProjectChatSnapshot {
    requestedRoots.append(rootId)
    if let error { throw error }
    let task = G0Transport.ProjectChatTask(taskId: "task", parentRunId: "parent", title: "Check", status: "blocked",
      conversationId: child, providerId: "rotom", agentProfileId: "rotom:default", activeRunId: "child-run", blocker: "approval")
    return .init(cwd: cwd, rootId: root, providerId: "codex", tasks: [task], hasMore: false)
  }

  func projectHistory(cwd: String, target: G0Transport.ProjectChatTarget, before: Int?) async throws -> G0Transport.RunHistoryTurnsPage {
    reads.append((target, before))
    if let gate { await gate.pause() }
    let offset = before == nil ? 1 : 0
    return .init(turns: [.init(runId: "turn-\(offset)", userText: "same prompt", items: [])],
                 offset: offset, totalTurns: 2, hasOlder: offset > 0, snapshot: snapshot,
                 source: "managed_conversation", completeness: "partial")
  }
}

extension CatalogRefreshChecks {
  @MainActor static func checkProjectChat(connections: RemoteConnectionStore, directory: URL) async throws -> [(String, Bool)] {
    var checks: [(String, Bool)] = []
    let model = AppModel(connections: connections, historyDisk: RemoteHistoryCache(directory: directory), stateDirectory: nil)
    let scope = model.targetCoordinator.localScope
    let other = ExecutionTargetScope(gatewayHostId: scope.gatewayHostId, targetId: "peer", binding: "other",
                                     hostId: "other", label: "Mac", gatewayIdentity: scope.gatewayIdentity)
    let source = ProjectChatCheckSource()
    let main = G0Transport.ProjectChatTarget(rootId: source.root, conversationId: source.root)
    let child = G0Transport.ProjectChatTarget(rootId: source.root, conversationId: source.child)
    let reader = ProjectChatReader(location: .init(scope: scope, cwd: "/repo", label: "repo", target: nil))
    await reader.refresh(using: source, open: false, includeHistory: true)
    checks.append(("project.noImplicitCreation", source.requestedRoots.isEmpty && source.reads.isEmpty))
    await reader.refresh(using: source, open: true, includeHistory: true)
    await reader.refresh(using: source, open: false, includeHistory: false)
    checks.append(("project.refreshPinsRoot", source.requestedRoots == [nil, source.root] &&
                   source.reads.count == 1 && source.reads.first?.0 == main && reader.session?.task == nil))
    source.snapshot = "changed"
    await reader.loadOlder(using: source)
    checks.append(("project.stalePageDoesNotSplice", reader.olderFailure == .historyChanged &&
                   reader.history?.turns.count == 1 && reader.history?.offset == 1))
    await reader.refresh(using: source, open: false, includeHistory: true)
    await reader.loadOlder(using: source)
    checks.append(("project.exactOlderPage", reader.history?.turns.compactMap(\.runId) == ["turn-0", "turn-1"] &&
                   source.reads.last?.1 == 1 && reader.history?.offset == 0 && reader.olderFailure == nil))
    let task = ProjectChatRoute(scope: scope, cwd: "/repo", label: "repo", target: child)
    let childReader = ProjectChatReader(location: task)
    await childReader.refresh(using: source, open: false, includeHistory: true)
    checks.append(("project.childOpensByProvenIdentity", source.reads.last?.0 == child &&
                   childReader.session?.activeRunId == "child-run" && childReader.session?.task?.blocker == "approval" &&
                   childReader.session?.agentProfileId == "rotom:default" && task.parent?.target == main))
    let unlinked = G0Transport.ProjectChatTarget(rootId: source.root, conversationId: UUID().uuidString.lowercased())
    let unknown = ProjectChatReader(location: .init(scope: scope, cwd: "/repo", label: "repo", target: unlinked))
    let count = source.reads.count
    await unknown.refresh(using: source, open: false, includeHistory: true)
    checks.append(("project.unlinkedChildCannotRead", unknown.failure == .unavailable && source.reads.count == count))
    let gate = RemoteRunStore.CatalogTestGate()
    source.gate = gate
    let stale = Task { await reader.refresh(using: source, open: false, includeHistory: true) }
    await gate.waitForArrival()
    source.error = .host(code: "grant_revoked")
    await reader.refresh(using: source, open: false, includeHistory: true)
    await gate.release()
    await stale.value
    checks.append(("project.revocationFencesStaleRead", reader.failure == .revoked && reader.session == nil && reader.history == nil))
    source.error = .host(code: "unknown_op")
    await childReader.refresh(using: source, open: false, includeHistory: true)
    checks.append(("project.oldHostCannotFallback", childReader.failure == .unsupported && childReader.history == nil))
    let ordinary = model.composerDraft(for: .newTask(scope))
    let project = model.composerDraft(for: .project(scope, main))
    ordinary.wrappedValue.text = "ordinary"
    project.wrappedValue.text = "project"
    model.openProjectChat(scope: scope, cwd: "/repo", label: "repo", target: child)
    model.composerDraft(for: .project(scope, child)).wrappedValue.text = "child"
    model.goBack()
    let identity = RemoteRunStore.SessionIdentity.project(providerId: "rotom", cwd: "/repo", projectChat: main)
    checks.append(("project.backAndDraftIsolation", model.route == task.parent.map(Route.projectChat) &&
                   model.chatDraft(for: identity, from: model.targetCoordinator.localStore).wrappedValue.text == "project" &&
                   model.composerDraft(for: .project(scope, child)).wrappedValue.text == "child" &&
                   model.composerDraft(for: .project(other, main)).wrappedValue.isEmpty && ordinary.wrappedValue.text == "ordinary"))
    let store = model.targetCoordinator.localStore
    store.mockMode = true
    store.activeSessionIdentity = identity
    store.runId = "ledger"
    store.liveHostRunId = "trace"
    func waiting(_ id: String, origin: String) throws -> G0Transport.LiveRun {
      try JSONDecoder().decode(G0Transport.LiveRun.self, from: Data("""
      {"origin":"\(origin)","runId":"\(id)","providerId":"rotom","cwd":"/repo","prompt":"review","state":"waiting",
       "questions":[{"runId":"\(id)","questionId":"q1","questionKind":"permission","questions":[]}]}
      """.utf8))
    }
    let mac = try waiting("trace", origin: "mac")
    let another = try waiting("elsewhere", origin: "mac")
    store.liveRuns = [mac, another, try waiting("ledger", origin: "remote")]
    store.pendingQuestions = mac.questions
    checks.append(("project.oneDecisionPerRun", store.waitingLiveRuns == [another]))
    let shown = store.questionIdentity(mac.questions[0])
    store.activeSessionIdentity = .project(providerId: "rotom", cwd: "/repo", projectChat: child)
    model.answerPresentedQuestion(shown, owner: store, answers: ["review": "yes"])
    checks.append(("project.staleAnswerDoesNotSettleChild", store.pendingQuestions == mac.questions))
    model.answerPresentedQuestion(store.questionIdentity(mac.questions[0]), owner: store, answers: [:], cancel: true)
    checks.append(("project.currentAnswerReachesOwner", store.pendingQuestions.isEmpty))
    return checks
  }
}
