import Foundation

extension G0Transport {
  public struct ProjectChatTarget: Codable, Hashable, Sendable {
    public let rootId: String
    public let conversationId: String

    public init(rootId: String, conversationId: String) {
      self.rootId = rootId
      self.conversationId = conversationId
    }

    public var isValid: Bool { Self.validID(rootId) && Self.validID(conversationId) }

    static func validID(_ id: String) -> Bool { G0Transport.canonicalVersion(id) == 4 }
  }

  private static func canonicalVersion(_ id: String) -> UInt8? {
    guard let uuid = UUID(uuidString: id), uuid.uuidString.lowercased() == id, uuid.uuid.8 >> 6 == 2 else { return nil }
    return uuid.uuid.6 >> 4
  }

  public struct ProjectChatTask: Codable, Hashable, Sendable {
    public let taskId: String
    public let parentRunId: String
    public let title: String
    public let status: String
    public let conversationId: String?
    public let providerId: String?
    public let agentProfileId: String?
    public let activeRunId: String?
    public let blocker: String?
    public let waitingFor: String?
    public let delivery: String?

    public init(taskId: String, parentRunId: String, title: String, status: String,
                conversationId: String? = nil, providerId: String? = nil, agentProfileId: String? = nil,
                activeRunId: String? = nil, blocker: String? = nil, waitingFor: String? = nil, delivery: String? = nil) {
      self.taskId = taskId; self.parentRunId = parentRunId; self.title = title; self.status = status
      self.conversationId = conversationId; self.providerId = providerId; self.agentProfileId = agentProfileId
      self.activeRunId = activeRunId; self.blocker = blocker; self.waitingFor = waitingFor; self.delivery = delivery
    }

    fileprivate var valid: Bool {
      guard G0Transport.projectText(taskId), G0Transport.projectText(parentRunId),
            G0Transport.projectText(title, limit: 512),
            conversationId.map(ProjectChatTarget.validID) != false,
            ["pending", "waiting", "blocked", "completed", "failed", "unknown", "stopped", "taken_over", "revoked"].contains(status),
            blocker.map({ ["question", "approval", "message_approval"].contains($0) }) != false,
            waitingFor.map({ ["none", "work", "background"].contains($0) }) != false,
            delivery.map({ ["pending", "delivered", "confirmed", "revoked"].contains($0) }) != false else { return false }
      return G0Transport.validProjectBinding(providerId, agentProfileId, activeRunId)
    }
  }

  public struct ProjectChatSnapshot: Codable, Hashable, Sendable {
    public let cwd: String
    public let rootId: String
    public let delegationDisabled: Bool?
    public let providerId: String?
    public let agentProfileId: String?
    public let activeRunId: String?
    public let tasks: [ProjectChatTask]
    public let hasMore: Bool

    public init(cwd: String, rootId: String, providerId: String? = nil, agentProfileId: String? = nil,
                activeRunId: String? = nil, delegationDisabled: Bool? = nil, tasks: [ProjectChatTask], hasMore: Bool) {
      self.delegationDisabled = delegationDisabled
      self.cwd = cwd; self.rootId = rootId; self.providerId = providerId; self.agentProfileId = agentProfileId
      self.activeRunId = activeRunId; self.tasks = tasks; self.hasMore = hasMore
    }
  }

  struct ProjectChatRequest: Encodable {
    let op = "projectChat"
    let cwd: String
    let rootId: String?

    init(cwd: String, rootId: String?) throws {
      guard G0Transport.validProjectPath(cwd), rootId.map(ProjectChatTarget.validID) != false else { throw ProbeError.invalidArguments }
      self.cwd = cwd; self.rootId = rootId
    }

    func read(_ bytes: Data, target: ExecutionTargetBinding?) throws -> ProjectChatSnapshot {
      let response = try G0Transport.decodeRun(bytes, expectedTarget: target)
      guard let snapshot = response.projectChat, snapshot.cwd.utf8.elementsEqual(cwd.utf8),
            ProjectChatTarget.validID(snapshot.rootId), rootId == nil || rootId == snapshot.rootId,
            G0Transport.validProjectBinding(snapshot.providerId, snapshot.agentProfileId, snapshot.activeRunId),
            snapshot.tasks.count <= 32, snapshot.tasks.allSatisfy(\.valid),
            Set(snapshot.tasks.map(\.taskId)).count == snapshot.tasks.count else { throw ProbeError.unexpectedReply }
      let ids = [snapshot.rootId] + snapshot.tasks.compactMap(\.conversationId)
      guard Set(ids).count == ids.count else { throw ProbeError.unexpectedReply }
      return snapshot
    }
  }

  struct ProjectHistoryRequest: Encodable {
    let op = "projectHistory"
    let cwd: String
    let rootId: String
    let conversationId: String
    let before: Int?

    init(cwd: String, target: ProjectChatTarget, before: Int?) throws {
      guard G0Transport.validProjectPath(cwd), target.isValid, before.map({ $0 > 0 }) != false else { throw ProbeError.invalidArguments }
      self.cwd = cwd; self.rootId = target.rootId; self.conversationId = target.conversationId; self.before = before
    }

    func read(_ bytes: Data, target: ExecutionTargetBinding?) throws -> RunHistoryTurnsPage {
      let response = try G0Transport.decodeRun(bytes, expectedTarget: target)
      guard let page = response.page, page.source == "managed_conversation",
            page.snapshot.utf8.count == 64,
            page.snapshot.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil,
            !page.turns.isEmpty || (before == nil && page.totalTurns == 0),
            page.turns.allSatisfy({ turn in
              guard let id = turn.runId, G0Transport.projectText(id) else { return false }
              return turn.items.allSatisfy { $0.kind == "output" }
            }) else { throw ProbeError.unexpectedReply }
      return try page.validated(before: before, limit: 10, expectedSnapshot: nil, managed: true)
    }
  }

  public static func validProjectPath(_ cwd: String) -> Bool {
    cwd.hasPrefix("/") && projectText(cwd, limit: 16_384) &&
      !cwd.split(separator: "/").contains(where: { $0 == "." || $0 == ".." })
  }

  private static func projectText(_ value: String, limit: Int = 256) -> Bool {
    !value.isEmpty && value.utf16.count <= limit && !value.utf8.contains(0)
  }

  private static func validProjectBinding(_ provider: String?, _ profile: String?, _ runID: String?) -> Bool {
    if let provider, !projectText(provider) { return false }
    if let profile, !projectText(profile) { return false }
    guard let runID else { return true }
    if let version = canonicalVersion(runID) { return version == 4 || version == 5 }
    return runID.range(of: "^(remote-)?run-[a-z0-9]{1,24}-[a-z0-9]{1,12}$", options: .regularExpression) != nil
  }

  static func validateProjectSubmission(detail: String, target: ProjectChatTarget?) throws {
    guard let body = try JSONSerialization.jsonObject(with: Data(detail.utf8)) as? [String: Any] else {
      throw ProbeError.invalidArguments
    }
    guard let target else {
      guard body["projectChat"] == nil else { throw ProbeError.invalidArguments }
      return
    }
    guard target.isValid,
          let cwd = body["cwd"] as? String, validProjectPath(cwd),
          let provider = body["providerId"] as? String, projectText(provider),
          body["projectChat"] as? [String: String] == ["rootId": target.rootId, "conversationId": target.conversationId],
          Set(body.keys).isSubset(of: ["cwd", "providerId", "agentProfileId", "prompt", "modelId", "modelProviderId",
                                     "effort", "permissionMode", "attachments", "projectChat"]) else {
      throw ProbeError.invalidArguments
    }
  }

  public static func relayProjectChat(endpoint: RelayEndpoint, identity: G0ProbeIdentity, cwd: String,
                                      rootId: String? = nil) async throws -> ProjectChatSnapshot {
    let query = try ProjectChatRequest(cwd: cwd, rootId: rootId)
    let bytes = try await exchangeRelay(endpoint: endpoint, mode: "run", identity: identity,
                                        request: JSONEncoder().encode(query), replayable: rootId != nil)
    return try query.read(bytes, target: endpoint.executionTarget)
  }

  public static func relayProjectHistory(endpoint: RelayEndpoint, identity: G0ProbeIdentity, cwd: String,
                                         target: ProjectChatTarget, before: Int? = nil) async throws -> RunHistoryTurnsPage {
    let query = try ProjectHistoryRequest(cwd: cwd, target: target, before: before)
    let bytes = try await exchangeRelay(endpoint: endpoint, mode: "run", identity: identity,
                                        request: JSONEncoder().encode(query), lane: .bulk)
    return try query.read(bytes, target: endpoint.executionTarget)
  }
}
