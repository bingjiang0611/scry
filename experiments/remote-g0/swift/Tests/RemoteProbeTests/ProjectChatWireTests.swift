import Foundation
import XCTest
@testable import RemoteTransport

final class ProjectChatWireTests: XCTestCase {
  private let root = "15e08904-7990-4073-bb23-235f6c0a0384"
  private let child = "99654441-b415-456a-8341-5938f37695eb"
  private let peer = G0Transport.ExecutionTargetBinding(id: "target", binding: String(repeating: "a", count: 64))

  private func object(_ data: Data) throws -> [String: Any] {
    try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
  }

  func testOpeningAndReadingAnExistingRootAreDifferentRequests() throws {
    let open = try G0Transport.ProjectChatRequest(cwd: "/repo", rootId: nil)
    let read = try G0Transport.ProjectChatRequest(cwd: "/repo", rootId: root)
    XCTAssertEqual(try object(JSONEncoder().encode(open)) as? [String: String], ["op": "projectChat", "cwd": "/repo"])
    XCTAssertEqual(try object(JSONEncoder().encode(read))["rootId"] as? String, root)
    let bytes = Data("""
      {"projectChat":{"cwd":"/repo","rootId":"\(root)","providerId":"rotom","agentProfileId":"rotom:default",
      "activeRunId":"run-1-a","delegationDisabled":true,"tasks":[{"taskId":"t","parentRunId":"r","title":"Review","status":"blocked",
      "conversationId":"\(child)","blocker":"question","waitingFor":"work","delivery":"pending"},
      {"taskId":"outside","parentRunId":"r","title":"Elsewhere","status":"waiting"}],"hasMore":true}}
      """.utf8)
    let snapshot = try open.read(bytes, target: nil)
    XCTAssertEqual(snapshot, try read.read(bytes, target: nil))
    XCTAssertEqual(snapshot.activeRunId, "run-1-a")
    XCTAssertEqual(snapshot.delegationDisabled, true)
    XCTAssertEqual(snapshot.agentProfileId, "rotom:default")
    XCTAssertEqual(snapshot.tasks.map(\.conversationId), [child, nil])
    XCTAssertEqual(snapshot.tasks[0].blocker, "question")
    XCTAssertTrue(snapshot.hasMore)
    XCTAssertThrowsError(try G0Transport.ProjectChatRequest(cwd: "/different", rootId: root).read(bytes, target: nil))
    XCTAssertThrowsError(try G0Transport.ProjectChatRequest(cwd: "/repo", rootId: child).read(bytes, target: nil))
    XCTAssertThrowsError(try open.read(bytes, target: peer))
    XCTAssertThrowsError(try open.read(Data(#"{"error":"unknown_op"}"#.utf8), target: nil)) { error in
      XCTAssertEqual(error as? G0Transport.RunError, .host(code: "unknown_op"))
    }
    XCTAssertThrowsError(try open.read(Data(#"{"sessions":[]}"#.utf8), target: nil))
    let ambiguous = String(decoding: bytes, as: UTF8.self).replacingOccurrences(of: child, with: root)
    XCTAssertThrowsError(try open.read(Data(ambiguous.utf8), target: nil))
    XCTAssertThrowsError(try G0Transport.ProjectChatRequest(cwd: "", rootId: nil))
    for value in ["", "native-session", root.uppercased(), root.replacingOccurrences(of: "-4073-", with: "-1073-")] {
      XCTAssertThrowsError(try G0Transport.ProjectChatRequest(cwd: "/repo", rootId: value))
    }
  }

  func testWakeIDsAreRunsAndCannotBecomeConversationIDs() throws {
    let wake = "ab4051da-bd90-5bec-8687-25578b2814bd"
    let bytes = Data("""
      {"runId":"\(wake)","origin":"agent","scope":"system","provider":"pi","cwd":"/repo","lifecycle":"dispatched",
       "traceRunId":"\(child)","revSeq":2,"promptPreview":null,"delegationNotice":true}
      """.utf8)
    let live = try XCTUnwrap(JSONDecoder().decode(G0Transport.SubscriptionRunRow.self, from: bytes).live)
    XCTAssertEqual(live.runId, wake)
    XCTAssertTrue(live.prompt.isEmpty)
    let request = try G0Transport.ProjectChatRequest(cwd: "/repo", rootId: nil)
    func read(main: String? = nil, task: String? = nil) throws -> G0Transport.ProjectChatSnapshot {
      let value = G0Transport.ProjectChatSnapshot(cwd: "/repo", rootId: root, activeRunId: main, tasks: [
        .init(taskId: "t", parentRunId: "parent", title: "Task", status: "waiting", conversationId: child, activeRunId: task)
      ], hasMore: false)
      return try request.read(JSONEncoder().encode(["projectChat": value]), target: nil)
    }
    XCTAssertEqual(try read(main: wake).activeRunId, wake)
    XCTAssertEqual(try read(task: wake).tasks.first?.activeRunId, wake)
    XCTAssertThrowsError(try G0Transport.ProjectChatRequest(cwd: "/repo", rootId: wake))
    XCTAssertFalse(G0Transport.ProjectChatTarget(rootId: root, conversationId: wake).isValid)
    for invalid in [wake.uppercased(), wake + "x", wake.replacingOccurrences(of: "-5bec-", with: "-1bec-"),
                    wake.replacingOccurrences(of: "-8687-", with: "-0687-")] {
      XCTAssertThrowsError(try read(main: invalid))
      XCTAssertThrowsError(try read(task: invalid))
    }
  }

  func testProjectHistoryUsesTheManagedAddressAndChecksOlderPageBoundaries() throws {
    let target = G0Transport.ProjectChatTarget(rootId: root, conversationId: child)
    let query = try G0Transport.ProjectHistoryRequest(cwd: "/repo", target: target, before: 1)
    let wrapped = try G0Transport.wrapExecutionTargetRequest(JSONEncoder().encode(query), target: peer)
    let request = try XCTUnwrap(try object(wrapped)["request"] as? [String: Any])
    XCTAssertEqual(Set(request.keys), ["op", "cwd", "rootId", "conversationId", "before"])
    XCTAssertEqual(request["op"] as? String, "projectHistory")
    XCTAssertEqual(request["rootId"] as? String, root)
    XCTAssertEqual(request["conversationId"] as? String, child)
    XCTAssertEqual(request["before"] as? Int, 1)
    func reply(offset: Int, count: Int = 1, source: String = "managed_conversation", proof: Any? = nil) throws -> Data {
      let page = G0Transport.RunHistoryTurnsPage(turns: (0..<count).map { .init(runId: "trace-\($0)", userText: "prompt", items: []) },
        offset: offset, totalTurns: 12, hasOlder: offset > 0, snapshot: String(repeating: "a", count: 64),
        source: source, completeness: "partial")
      var body = try object(JSONEncoder().encode(page))
      body["pageComplete"] = proof
      return try JSONSerialization.data(withJSONObject: ["page": body,
        "executionTarget": object(JSONEncoder().encode(peer))])
    }
    let managed = try query.read(reply(offset: 0), target: peer)
    XCTAssertNil(managed.pageComplete)
    let verified = try query.read(reply(offset: 0, proof: true), target: peer)
    XCTAssertEqual(verified.pageComplete, true)
    XCTAssertThrowsError(try query.read(reply(offset: 0, proof: false), target: peer))
    XCTAssertThrowsError(try query.read(reply(offset: 0, proof: "true"), target: peer))
    XCTAssertEqual(managed.turns.first?.userText, "prompt")
    XCTAssertThrowsError(try managed.validated(before: 1, limit: 10, expectedSnapshot: nil))
    XCTAssertThrowsError(try managed.validatedOlder(limit: 10, expectedSnapshot: nil))
    XCTAssertThrowsError(try query.read(reply(offset: 1), target: peer))
    XCTAssertThrowsError(try query.read(reply(offset: 1, count: 0), target: peer))
    XCTAssertThrowsError(try query.read(reply(offset: 0, source: "pi_native"), target: peer))
    XCTAssertThrowsError(try query.read(reply(offset: 0), target: .init(id: "other", binding: peer.binding)))
    let newest = try G0Transport.ProjectHistoryRequest(cwd: "/repo", target: target, before: nil)
    XCTAssertEqual(try newest.read(reply(offset: 2, count: 10), target: peer).offset, 2)
    XCTAssertThrowsError(try newest.read(reply(offset: 1, count: 11), target: peer))
    XCTAssertThrowsError(try G0Transport.ProjectHistoryRequest(cwd: "/repo", target: target, before: 0))
  }

  func testSubmissionKeepsIntentAndFenceAndNeverUsesNativeResume() throws {
    let target = G0Transport.ProjectChatTarget(rootId: root, conversationId: child)
    let detail = """
      {"cwd":"/repo","providerId":"pi","agentProfileId":"pi:test","prompt":"question",
       "projectChat":{"rootId":"\(root)","conversationId":"\(child)"},"permissionMode":"full_access","attachments":[]}
      """
    try G0Transport.validateProjectSubmission(detail: detail, target: target)
    XCTAssertThrowsError(try G0Transport.validateProjectSubmission(detail: detail, target: nil))
    XCTAssertNoThrow(try G0Transport.validateProjectSubmission(detail: #"{"resume":"native"}"#, target: nil))
    for logID: String? in [nil, "log-1"] {
      let request = G0Transport.RunSubmitRequest(intentId: "original", detail: detail, knownLogId: logID,
        mode: "queue", projectChat: target)
      let bytes = try G0Transport.wrapExecutionTargetRequest(JSONEncoder().encode(request), target: peer)
      let forwarded = try XCTUnwrap(try object(bytes)["request"] as? [String: Any])
      XCTAssertEqual(forwarded["op"] as? String, "projectSubmit")
      XCTAssertEqual(forwarded["intentId"] as? String, "original")
      XCTAssertEqual(forwarded["knownLogId"] as? String, logID)
      XCTAssertEqual(forwarded["mode"] as? String, "queue")
      XCTAssertEqual(forwarded["detail"] as? String, detail)
    }
    XCTAssertThrowsError(try G0Transport.validateProjectSubmission(detail: detail, target: .init(rootId: root, conversationId: root)))
    for name in ["resume", "queueBehindRunId", "workspace", "forkLastTurn", "restartLastTurn", "local"] {
      var changed = try object(Data(detail.utf8))
      changed[name] = "not-a-project-route"
      let invalid = String(decoding: try JSONSerialization.data(withJSONObject: changed), as: UTF8.self)
      XCTAssertThrowsError(try G0Transport.validateProjectSubmission(detail: invalid, target: target), name)
    }
  }

  func testCatalogKeepsProjectAndNativeIdentifiersSeparate() throws {
    let bytes = Data("""
      {"sessionKey":"managed","conversationId":"\(root)","cwd":"/repo/tree","projectMain":true,"ts":4,"revSeq":1,
       "catalog":{"projectCwd":"/repo","preview":"hello"}}
      """.utf8)
    let row = try JSONDecoder().decode(G0Transport.SubscriptionSessionRow.self, from: bytes).reference
    XCTAssertEqual(row.conversationId, root)
    XCTAssertEqual(row.projectCwd, "/repo")
    XCTAssertEqual(row.projectMain, true)
    XCTAssertNil(row.externalSessionId)
    let old = try JSONDecoder().decode(G0Transport.SubscriptionSessionRow.self,
      from: Data(#"{"sessionKey":"native","cwd":"/repo","ts":4,"revSeq":1}"#.utf8)).reference
    XCTAssertNil(old.projectMain)
    XCTAssertEqual(old.externalSessionId, "native")
  }
}
