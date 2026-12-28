import Foundation
import Observation
import RemoteTransport

struct ProjectChatRoute: Hashable {
  let scope: ExecutionTargetScope
  let cwd: String
  let label: String
  // Only an explicit project-name tap starts without an assigned target.
  let target: G0Transport.ProjectChatTarget?

  var parent: Self? {
    guard let target, target.conversationId != target.rootId else { return nil }
    return Self(scope: scope, cwd: cwd, label: label,
                target: .init(rootId: target.rootId, conversationId: target.rootId))
  }
}

struct ProjectChatSession: Equatable {
  let snapshot: G0Transport.ProjectChatSnapshot
  let target: G0Transport.ProjectChatTarget
  let task: G0Transport.ProjectChatTask?

  init(snapshot: G0Transport.ProjectChatSnapshot, location: ProjectChatRoute) throws {
    let root = snapshot.rootId
    let target = location.target ?? .init(rootId: root, conversationId: root)
    guard target.isValid, target.rootId == root, snapshot.cwd.utf8.elementsEqual(location.cwd.utf8) else {
      throw ProjectChatFailure.unavailable
    }
    self.snapshot = snapshot
    self.target = target
    if target.conversationId == root {
      task = nil
    } else {
      guard let child = snapshot.tasks.first(where: { $0.conversationId == target.conversationId }) else {
        throw ProjectChatFailure.unavailable
      }
      task = child
    }
  }

  var providerId: String? { task == nil ? snapshot.providerId : task?.providerId }
  var agentProfileId: String? { task == nil ? snapshot.agentProfileId : task?.agentProfileId }
  var activeRunId: String? { task == nil ? snapshot.activeRunId : task?.activeRunId }
}

enum ProjectChatFailure: Error, Equatable {
  case unpaired, disconnected, unsupported, revoked, unavailable, historyChanged, invalidReply

  init(_ error: Error) {
    if let failure = error as? Self { self = failure; return }
    if case let G0Transport.RunError.host(code) = error {
      switch code {
      case "unknown_op", "unsupported_op", "protocol_upgrade_host", "protocol_upgrade_client",
           "protocol_mismatch", "invalid_target_request", "execution_targets_unavailable":
        self = .unsupported
      case "device_not_authorized", "grant_expired", "grant_revoked", "unauthorized":
        self = .revoked
      case "execution_target_gateway_offline", "execution_target_offline", "mux_busy":
        self = .disconnected
      default:
        self = .unavailable
      }
    } else if error is RemoteRunClient.ClientError {
      self = .unpaired
    } else if RelayTransportError.permitsReadRecovery(error) {
      self = .disconnected
    } else {
      self = .invalidReply
    }
  }
}

// The offset counts host slots, including discarded turns. Never advance the
// cursor by the number of bubbles left after display filtering.
struct ProjectChatHistory: Equatable {
  private(set) var turns: [G0Transport.RunHistoryTurn]
  private(set) var offset: Int
  let total: Int
  let snapshot: String
  private var containsGap: Bool
  var partial: Bool { offset > 0 || containsGap }

  init(latest page: G0Transport.RunHistoryTurnsPage) {
    turns = page.turns
    offset = page.offset
    total = page.totalTurns
    snapshot = page.snapshot
    containsGap = page.completeness != "complete" && page.pageComplete != true
  }

  mutating func prepend(_ page: G0Transport.RunHistoryTurnsPage) throws {
    guard page.snapshot == snapshot, page.totalTurns == total, page.offset < offset,
          page.turns.count == offset - page.offset else { throw ProjectChatFailure.historyChanged }
    turns = page.turns + turns
    offset = page.offset
    // A legacy host cannot distinguish a page boundary from missing evidence.
    containsGap = containsGap || page.pageComplete != true
  }

  enum Entry: Equatable {
    case history(Int, G0Transport.RunHistoryTurn)
    case focused(String?)
  }

  @MainActor
  func entries(focused run: RemoteRunStore?) -> [Entry] {
    var result: [Entry] = []
    let trace = run?.liveHostRunId
    var matched = false
    for (slot, turn) in turns.enumerated() {
      let current = trace != nil && trace == turn.runId
      if current { matched = true }
      guard turn.discardedAt == nil else { continue }
      if current, let run, !run.output.isEmpty, !run.terminalDrainCompleted || turn.items.isEmpty {
        result.append(.focused(turn.userText))
      } else {
        result.append(.history(offset + slot, turn))
      }
    }
    // Only an unfinished stream can precede its slot. An absent completed
    // turn may be outside the window or have been removed by a rewind.
    if let run, !matched, !run.terminalDrainCompleted, run.prompt != nil || !run.output.isEmpty {
      result.append(.focused(nil))
    }
    return result
  }
}

@MainActor
protocol ProjectChatSource {
  func projectChat(cwd: String, rootId: String?) async throws -> G0Transport.ProjectChatSnapshot
  func projectHistory(cwd: String, target: G0Transport.ProjectChatTarget,
                      before: Int?) async throws -> G0Transport.RunHistoryTurnsPage
}

extension RemoteRunClient: ProjectChatSource {}

@MainActor
@Observable
final class ProjectChatReader {
  let location: ProjectChatRoute
  private(set) var session: ProjectChatSession?
  private(set) var history: ProjectChatHistory?
  private(set) var failure: ProjectChatFailure?
  private(set) var olderFailure: ProjectChatFailure?
  private(set) var refreshing = false
  private(set) var loadingOlder = false
  private(set) var revision = 0
  private(set) var rootId: String?
  @ObservationIgnored private var generation = 0
  @ObservationIgnored private var olderGeneration = 0

  init(location: ProjectChatRoute) {
    self.location = location
    self.rootId = location.target?.rootId
  }

  func invalidate() {
    generation += 1
    if refreshing && history == nil { failure = .disconnected }
    refreshing = false
    invalidateOlder()
  }

  private func invalidateOlder() {
    olderGeneration += 1
    loadingOlder = false
  }

  var waitingForConnection: Bool { failure == .unpaired || failure == .disconnected }

  func refresh(using client: (any ProjectChatSource)?, open: Bool, includeHistory: Bool,
               reconnectingAt route: ProjectChatRoute? = nil) async {
    if let route {
      // Only resume a failed open on its original grant and project. Catalog
      // updates have no authority to create a root or retry a refused request.
      guard route == location, route.cwd.utf8.elementsEqual(location.cwd.utf8),
            waitingForConnection, !refreshing else { return }
    } else if !open && rootId == nil { return }
    guard let client else {
      if failure == nil || waitingForConnection { fail(.unpaired) }
      return
    }
    guard !refreshing || rootId != nil else { return }
    generation += 1
    let ticket = generation
    refreshing = true
    defer { if ticket == generation { refreshing = false } }
    do {
      let snapshot = try await client.projectChat(cwd: location.cwd, rootId: rootId)
      guard ticket == generation, !Task.isCancelled else { return }
      guard rootId == nil || rootId == snapshot.rootId else { throw ProjectChatFailure.unavailable }
      let resolved = try ProjectChatSession(snapshot: snapshot, location: location)
      if resolved.task?.status == "revoked", session?.task?.status != "revoked" { invalidateOlder() }
      rootId = snapshot.rootId
      session = resolved
      if includeHistory || history == nil {
        let latest = try await client.projectHistory(cwd: location.cwd, target: resolved.target, before: nil)
        guard ticket == generation, !Task.isCancelled else { return }
        if history?.snapshot != latest.snapshot || history?.total != latest.totalTurns {
          invalidateOlder()
          history = ProjectChatHistory(latest: latest)
          olderFailure = nil
          revision += 1
        }
      }
      failure = nil
    } catch {
      guard ticket == generation, !Task.isCancelled else { return }
      fail(ProjectChatFailure(error))
    }
  }

  func loadOlder(using client: any ProjectChatSource) async {
    guard let session, let before = history?.offset, before > 0, !refreshing, !loadingOlder else { return }
    let ticket = olderGeneration
    loadingOlder = true
    defer { if ticket == olderGeneration { loadingOlder = false } }
    do {
      let page = try await client.projectHistory(cwd: location.cwd, target: session.target, before: before)
      guard ticket == olderGeneration, !Task.isCancelled else { return }
      try history?.prepend(page)
      revision += 1
      olderFailure = nil
    } catch {
      guard ticket == olderGeneration, !Task.isCancelled else { return }
      let reason = ProjectChatFailure(error)
      // A failed page does not invalidate turns already read from this target.
      if case let G0Transport.RunError.host(code) = error,
         ["invalid_project_chat_target", "execution_target_binding_changed", "unknown_connection"].contains(code) {
        fail(.unavailable)
      } else if reason == .revoked {
        fail(reason)
      } else {
        olderFailure = reason
      }
    }
  }

  private func fail(_ reason: ProjectChatFailure) {
    if reason != .disconnected {
      invalidate()
      session = nil
      history = nil
      olderFailure = nil
    }
    failure = reason
  }
}
