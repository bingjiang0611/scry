import Foundation
import RemoteTransport

extension RemoteRunStore {
  // Earlier clients ignore new Codable fields. Use a new envelope version
  // whenever a native-only decoder would lose a managed conversation address.
  private func matchesStoredScope(version: Int, projectGateway: String?, managed: Bool,
                                  connection: RemoteConnection) -> Bool {
    if !managed { return version == 1 && projectGateway == nil }
    return version == 2 && projectGateway == RemoteHistoryCache.catalogKey(connection: connection, target: targetScope)
  }

  func validSubmission(_ pending: PendingSubmission) -> Bool {
    guard pending.identity.matchesProjectRouting(pending.routing) else { return false }
    if pending.identity.projectChat == nil { return pending.projectQueued == nil }
    return ownsProjectConversation(pending.identity)
  }

  private func validCheckpoint(_ checkpoint: RecoveryCheckpoint, connection: RemoteConnection) -> Bool {
    let managed = checkpoint.identity.projectChat != nil
    return checkpoint.hostId == connection.hostId &&
      matchesStoredScope(version: checkpoint.version, projectGateway: checkpoint.projectGateway, managed: managed, connection: connection) &&
      checkpoint.identity.matchesProjectRouting(checkpoint.routing) && (!managed || ownsProjectConversation(checkpoint.identity))
  }

  var recoveryURL: URL? {
    if historyOnly { return nil }
    return stateDirectory?.appendingPathComponent("active-run.json", isDirectory: false)
  }

  func saveRecoveryCheckpoint(intentId: String?, routing: RemoteRunClient.Routing?,
                                      identity: SessionIdentity, runId: String?) -> Bool {
    if skipsStateIOUnderTestMode { return true }
    guard let connection = loadConnection(), let url = recoveryURL else {
      submitError = "无法保存恢复记录：尚未配对或存储目录不可用"
      return false
    }
    let managed = identity.projectChat != nil
    let checkpoint = RecoveryCheckpoint(version: managed ? 2 : 1, hostId: connection.hostId, intentId: intentId,
      routing: routing, identity: identity, runId: runId,
      projectGateway: managed ? RemoteHistoryCache.catalogKey(connection: connection, target: targetScope) : nil)
    guard validCheckpoint(checkpoint, connection: connection) else {
      submitError = ConnectionCopy.sessionContextMismatch
      return false
    }
    do {
      try Self.writeProtected(JSONEncoder().encode(checkpoint), to: url)
      return true
    } catch {
      submitError = "无法保存恢复记录：\(Self.describe(error))"
      return false
    }
  }

  static func writeProtected(_ data: Data, to url: URL) throws {
    let directory = url.deletingLastPathComponent()
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
      attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
    try data.write(to: url, options: .atomic)
    try FileManager.default.setAttributes(
      [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication], ofItemAtPath: url.path)
  }

  struct OutboxFile: Codable {
    let version: Int
    let hostId: String
    let items: [PendingSubmission]
    var projectGateway: String? = nil
  }

  var outboxURL: URL? {
    recoveryURL?.deletingLastPathComponent().appendingPathComponent("outbox.json", isDirectory: false)
  }

  // Write the outbox before the first send: a message that is not on disk would
  // be forgotten by a killed app even though the host may never have received it.
  func persistOutbox(_ items: [PendingSubmission]) -> Bool {
    guard items.allSatisfy({ validSubmission($0) }) else {
      submitError = ConnectionCopy.sessionContextMismatch
      return false
    }
    if skipsStateIOUnderTestMode { return true }
    guard let url = outboxURL else {
      submitError = "无法保存待发送消息：存储目录不可用"
      return false
    }
    do {
      if items.isEmpty {
        do { try FileManager.default.removeItem(at: url) }
        catch let error as CocoaError where error.code == .fileNoSuchFile { }
        attemptedDeliveryIntentIds = []
        return true
      }
      guard let connection = loadConnection() else {
        submitError = "无法保存待发送消息：尚未配对"
        return false
      }
      // State writes are synchronous on the MainActor, but an older snapshot
      // can still be supplied by another outbox operation. Never let such a
      // snapshot erase a durable attempt marker for an item it retains.
      var protectedItems = items
      for index in protectedItems.indices where attemptedDeliveryIntentIds.contains(protectedItems[index].intentId) {
        protectedItems[index].attempted = true
      }
      let managed = protectedItems.contains { $0.identity.projectChat != nil }
      let file = OutboxFile(version: managed ? 2 : 1, hostId: connection.hostId, items: protectedItems,
        projectGateway: managed ? RemoteHistoryCache.catalogKey(connection: connection, target: targetScope) : nil)
      try Self.writeProtected(JSONEncoder().encode(file), to: url)
      attemptedDeliveryIntentIds.formIntersection(Set(items.map(\.intentId)))
      return true
    } catch {
      submitError = "无法保存待发送消息：\(Self.describe(error))"
      return false
    }
  }

  func restoreOutbox() {
    guard let url = outboxURL, FileManager.default.fileExists(atPath: url.path) else { return }
    do {
      let file = try JSONDecoder().decode(OutboxFile.self, from: Data(contentsOf: url))
      guard let connection = loadConnection(), file.hostId == connection.hostId,
            matchesStoredScope(version: file.version, projectGateway: file.projectGateway,
              managed: file.items.contains { $0.identity.projectChat != nil }, connection: connection),
            file.items.allSatisfy({ validSubmission($0) }) else {
        submitError = "本地待发送消息不属于当前已配对主机，未发送"
        return
      }
      outbox = file.items.map { item in
        var restored = item
        if restored.failure != nil {
          // Older versions could persist an attempted marker and a rejection
          // together with a synthetic uncertainty. The host's rejection wins.
          restored.uncertainty = nil
        } else if restored.attempted != false && restored.uncertainty == nil {
          restored.uncertainty = restored.attempted == true ? "delivery_attempted" : "legacy_delivery_state_unknown"
        }
        return restored
      }
      attemptedDeliveryIntentIds = Set(outbox.compactMap { $0.attempted != false ? $0.intentId : nil })
    } catch {
      submitError = "本地待发送消息损坏，未发送：\(Self.describe(error))"
    }
  }

  func clearRecoveryCheckpoint() {
    if skipsStateIOUnderTestMode { return }
    guard let url = recoveryURL else { return }
    do { try Self.removeStateFile(at: url) }
    catch { submitError = "无法清除恢复记录：\(Self.describe(error))" }
  }

  // Keep the checkpoint until the outbox write commits. A restart between the two
  // writes recovers that same intent paused, never as a fresh send.
  func persistUncertainDiscard(_ remaining: [PendingSubmission], removing pending: PendingSubmission,
                               focused: Bool) -> Bool {
    guard !skipsStateIOUnderTestMode, let url = recoveryURL else { return persistOutbox(remaining) }
    let data: Data
    do {
      data = try Data(contentsOf: url)
    } catch let error as CocoaError where error.code == .fileReadNoSuchFile || error.code == .fileNoSuchFile {
      return persistOutbox(remaining)
    } catch {
      return false
    }
    let checkpoint = try? JSONDecoder().decode(RecoveryCheckpoint.self, from: data)
    if let checkpoint {
      guard checkpoint.intentId == pending.intentId, checkpoint.runId == nil else { return persistOutbox(remaining) }
      guard let connection = loadConnection(), validCheckpoint(checkpoint, connection: connection) else { return false }
    }
    // Only the focused item can repair a corrupt checkpoint. Otherwise losing
    // power after the outbox write would leave no usable copy of its input.
    if checkpoint?.routing == nil {
      guard focused else { return false }
      guard FileManager.default.isDeletableFile(atPath: url.path) else {
        submitError = "无法清除恢复记录：\(Self.describe(CocoaError(.fileWriteNoPermission)))"
        return false
      }
      guard saveRecoveryCheckpoint(intentId: pending.intentId, routing: pending.routing,
                                   identity: pending.identity, runId: nil) else { return false }
    }
    let attempted = attemptedDeliveryIntentIds
    guard persistOutbox(remaining) else { return false }
    do {
      try Self.removeStateFile(at: url)
      return true
    } catch {
      attemptedDeliveryIntentIds = attempted
      if persistOutbox(outbox) { submitError = "无法清除恢复记录：\(Self.describe(error))" }
      return false
    }
  }

  static func removeStateFile(at url: URL) throws {
    do { try FileManager.default.removeItem(at: url) }
    catch let error as CocoaError where error.code == .fileNoSuchFile { }
  }

  func restoreRecoveryCheckpoint() {
    guard let url = recoveryURL, FileManager.default.fileExists(atPath: url.path) else { return }
    do {
      let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
      guard let size = attributes[.size] as? NSNumber, size.intValue <= 2 * 1024 * 1024 else {
        throw CocoaError(.fileReadCorruptFile)
      }
      let checkpoint = try JSONDecoder().decode(RecoveryCheckpoint.self, from: Data(contentsOf: url))
      guard let connection = loadConnection(), validCheckpoint(checkpoint, connection: connection) else {
        submitError = "本地恢复记录不属于当前已配对主机"
        return
      }
      if checkpoint.runId == nil, let id = checkpoint.intentId,
         outbox.contains(where: { $0.intentId == id && $0.failure != nil }) {
        clearRecoveryCheckpoint()
        return
      }
      func restoreContext(_ identity: SessionIdentity, _ routing: RemoteRunClient.Routing?) {
        activeSessionIdentity = identity
        modelSelectionSession = identity
        activeRouting = routing
        // A follow-up's known destination outlives its pending receipt. The
        // next Provider session event can advance it, a reply cannot erase it.
        liveExternalSessionId = routing?.resume ?? identity.externalSessionId
        contextNeedsRestore = routing != nil
        prompt = routing?.prompt
        sentAttachments = routing?.attachments.map(SentAttachment.init) ?? []
      }
      if let runId = checkpoint.runId {
        restoreContext(checkpoint.identity, checkpoint.routing)
        self.runId = runId
        terminalDrainCompleted = false
        lifecycle = .recorded
        if let client = makeClient() {
          startPolling(runId: runId, client: client, generation: generation, identity: checkpoint.identity)
        } else {
          observationInterrupted = true
          submitError = "已恢复运行标识，但当前配对凭据不可用"
        }
      } else if let intentId = checkpoint.intentId, let routing = checkpoint.routing {
        // The outbox owns delivery state; a focus checkpoint alone cannot
        // prove that an earlier request was never submitted.
        let pending = outbox.first { $0.intentId == intentId }
          ?? PendingSubmission(intentId: intentId, routing: routing, identity: checkpoint.identity,
                               uncertainty: "legacy_delivery_state_unknown", attempted: nil)
        if pending.identity.projectChat != nil || checkpoint.identity.projectChat != nil {
          guard pending.identity == checkpoint.identity, pending.routing == routing, !pending.isQueued else {
            submitError = ConnectionCopy.sessionContextMismatch
            return
          }
        }
        if let index = outbox.firstIndex(where: { $0.intentId == intentId }) {
          outbox[index] = pending
        } else {
          outbox.append(pending)
        }
        _ = persistOutbox(outbox)
        restoreContext(pending.identity, pending.routing)
        pendingSubmission = pending
        terminalDrainCompleted = false
        lifecycle = .submitting
      } else {
        submitError = "本地恢复记录不完整，未自动执行任何操作"
      }
    } catch {
      submitError = "本地恢复记录损坏，未自动执行任何操作：\(Self.describe(error))"
    }
  }
}
