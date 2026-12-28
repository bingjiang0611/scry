import Foundation
import NIOCore
import NIOPosix
import NIOHTTP1
import NIOWebSocket
import NIOSSL
import NIOTLS

extension G0Transport {
  // --- Post-pairing RUN channel (relay mode "run", strict inner TLS 1.3 mTLS
  // presenting the CA-GRANTED device certificate). The host side is InnerMtlsHost
  // -> HostController; its op-based JSON wire is: request { op, intentId?, detail?,
  // cursor?, runId? }; response { runId, status } | { poll: { events, cursor } } |
  // { state } | { error }. These methods carry no trust of their own: the granted
  // cert on `identity` + the anchor-pinned inner TLS are the authorization.
  public struct RunSubmitOutcome: Sendable, Equatable { public let runId: String; public let status: String }
  public struct RunLedgerEvent: Sendable, Equatable, Codable {
    public let seq: Int
    public let at: Int
    public let runId: String
    public let kind: String
    public let intentId: String?
    public let detail: String?
  }
  public struct RunPollOutcome: Sendable, Equatable { public let events: [RunLedgerEvent]; public let cursor: Int }
  /// D1: the run's lifecycle plus the host's queue slot and hold. The slot is what makes the phone
  /// able to say "第 2 位" instead of a generic "排队中"; nil means the host did not report one.
  public struct RunQueueSnapshot: Sendable, Equatable {
    public let state: String?
    public let queuePosition: Int?
    public let queueHeld: Bool?
    public init(state: String?, queuePosition: Int?, queueHeld: Bool?) {
      self.state = state
      self.queuePosition = queuePosition
      self.queueHeld = queueHeld
    }
  }
  public struct RunQuestionOption: Sendable, Equatable, Codable {
    public let label: String; public let description: String; public let preview: String?
  }
  public struct RunQuestionPrompt: Sendable, Equatable, Codable {
    public let question: String; public let header: String; public let options: [RunQuestionOption]
    public let multiSelect: Bool; public let inputMode: String?
  }
  public struct RunQuestionRequest: Sendable, Equatable, Codable, Identifiable {
    public var id: String { questionId }
    public let runId: String; public let questionId: String; public let providerId: String?; public let agentId: String?
    public let questionKind: String?; public let source: String?; public let questions: [RunQuestionPrompt]
  }
  public struct RunQuestionResponse: Sendable, Equatable, Codable {
    public let runId: String; public let questionId: String; public let behavior: String; public let answers: [String: String]?
    public init(runId: String, questionId: String, behavior: String, answers: [String: String]? = nil) {
      self.runId = runId; self.questionId = questionId; self.behavior = behavior; self.answers = answers
    }
  }
  public struct RunQuestionAnswerOutcome: Sendable, Equatable, Codable { public let status: String }
  // One run the host proves is live right now. `remote` runs were submitted by a
  // paired device; `mac` runs belong to the Mac UI. Both carry open questions.
  // Absence from the list is "not observed", never "completed".
  public struct LiveRun: Sendable, Equatable, Codable, Identifiable {
    public var id: String { runId }
    public let origin: String
    public let runId: String
    public let providerId: String
    public let agentProfileId: String?
    public let cwd: String
    public let externalSessionId: String?
    public let prompt: String
    public let state: String
    public let questions: [RunQuestionRequest]
  }
  public struct LiveRunsOutcome: Sendable, Equatable, Codable {
    public let revision: String
    public let runs: [LiveRun]
    public let historyVersion: RunHistoryVersion?
  }
  // One host-authorized project directory the device may target. The device can
  // never authorize a new one; it only chooses among these, and the host
  // re-checks the cwd on submit regardless.
  public struct RunProjectRef: Sendable, Equatable, Codable {
    public let path: String; public let label: String
    public init(path: String, label: String) { self.path = path; self.label = label }
  }
  public struct RunDirectoryListing: Sendable, Equatable, Codable {
    public let current: RunProjectRef?; public let parent: RunProjectRef?; public let directories: [RunProjectRef]
    public init(current: RunProjectRef? = nil, parent: RunProjectRef? = nil, directories: [RunProjectRef]) {
      self.current = current; self.parent = parent; self.directories = directories
    }
  }
  public struct RunDirectoryPage: Sendable, Equatable, Codable {
    public let current: RunProjectRef?; public let parent: RunProjectRef?; public let directories: [RunProjectRef]
    public let cursor: Int; public let total: Int; public let hasMore: Bool; public let snapshot: String
  }
  public struct RunControlOption: Sendable, Equatable, Codable {
    public let id: String; public let label: String; public let description: String?; public let isDefault: Bool?
    public init(id: String, label: String, description: String? = nil, isDefault: Bool? = nil) {
      self.id = id; self.label = label; self.description = description; self.isDefault = isDefault
    }
  }
  public struct RunModelOption: Sendable, Equatable, Codable {
    public let id: String; public let providerId: String?; public let label: String
    public let description: String?; public let isDefault: Bool?; public let efforts: [RunControlOption]?
    public init(id: String, providerId: String? = nil, label: String, description: String? = nil,
                isDefault: Bool? = nil, efforts: [RunControlOption]? = nil) {
      self.id = id; self.providerId = providerId; self.label = label
      self.description = description; self.isDefault = isDefault; self.efforts = efforts
    }
    public var selectionId: String { (providerId ?? "") + "\u{1f}" + id }
  }
  // A selectable Provider context. Pi profiles share the canonical Provider id
  // while agentProfileId keeps their runtime/model catalogs distinct.
  public struct RunProviderRef: Sendable, Equatable, Codable {
    public let id: String; public let label: String; public let available: Bool; public let agentProfileId: String?
    public let modelId: String?; public let models: [RunModelOption]?
    public let efforts: [RunControlOption]?; public let permissions: [RunControlOption]?
    public let observedAt: Double?
    public init(id: String, label: String, available: Bool, agentProfileId: String? = nil, modelId: String? = nil,
                models: [RunModelOption]? = nil, efforts: [RunControlOption]? = nil,
                permissions: [RunControlOption]? = nil, observedAt: Double? = nil) {
      self.id = id; self.label = label; self.available = available; self.agentProfileId = agentProfileId
      self.modelId = modelId; self.models = models; self.efforts = efforts; self.permissions = permissions
      self.observedAt = observedAt
    }
  }
  public struct RunCommandRef: Sendable, Equatable, Codable, Identifiable {
    public let name: String; public let description: String; public let argumentHint: String?; public let source: String?
    public var id: String { name }
    public init(name: String, description: String, argumentHint: String? = nil, source: String? = nil) {
      self.name = name; self.description = description; self.argumentHint = argumentHint; self.source = source
    }
  }
  public struct RunCommandCatalog: Sendable, Equatable, Codable {
    public let commands: [RunCommandRef]; public let reason: String?
    public init(commands: [RunCommandRef], reason: String? = nil) { self.commands = commands; self.reason = reason }
  }
  // A session in the host catalog the device may browse. `externalSessionId` is
  // the Provider's resumable id (nil => pending/unresumable). Display metadata.
  public struct RunSessionRef: Sendable, Equatable, Codable {
    public let sessionId: String; public let externalSessionId: String?; public let providerId: String; public let agentProfileId: String?
    public let projectCwd: String?
    public let projectMain: Bool?
    public let conversationId: String?
    public let cwd: String; public let label: String; public let ts: Double; public let pinnedAt: Double?; public let isActive: Bool?
    // Host-recorded archive time. Only archived catalog reads carry it; nil means
    // "not archived" in the active catalog, never "unknown".
    public let archivedAt: Double?
    // The host's PERSISTED outcome of this session's latest turn (see
    // `TurnOutcome`). Only the Mac's turn record can prove an ending, so a host
    // that has none — never ran a turn, older host, unfinished run — sends
    // nothing. Absence is unknown, never success, and it outlives app restarts.
    public let lastRunOutcome: String?
    public let needsDesktopApproval: Bool?
    // Wire vocabulary of `lastRunOutcome`, the same four values the Mac accepts
    // (`isRemoteSessionOutcome` in src/shared/desktop-remote.ts).
    public enum TurnOutcome: String, Sendable, Equatable {
      case completed, failed, cancelled, interrupted
    }
    public var turnOutcome: TurnOutcome? { lastRunOutcome.flatMap(TurnOutcome.init(rawValue:)) }
    public init(sessionId: String, externalSessionId: String? = nil, providerId: String, agentProfileId: String? = nil,
                cwd: String, label: String, ts: Double, pinnedAt: Double? = nil, isActive: Bool? = nil,
                archivedAt: Double? = nil, lastRunOutcome: String? = nil, needsDesktopApproval: Bool? = nil,
                projectCwd: String? = nil, projectMain: Bool? = nil, conversationId: String? = nil) {
      self.sessionId = sessionId; self.externalSessionId = externalSessionId; self.providerId = providerId
      self.agentProfileId = agentProfileId; self.cwd = cwd; self.label = label; self.ts = ts; self.pinnedAt = pinnedAt
      self.isActive = isActive; self.archivedAt = archivedAt
      self.lastRunOutcome = lastRunOutcome
      self.needsDesktopApproval = needsDesktopApproval
      self.projectCwd = projectCwd; self.projectMain = projectMain; self.conversationId = conversationId
    }
  }
  public struct RunSessionPage: Sendable, Equatable, Codable {
    public let sessions: [RunSessionRef]
    public let cursor: Int; public let total: Int; public let hasMore: Bool; public let snapshot: String
    // The host confirmed the `known` snapshot is still current (no rows sent).
    public let unchanged: Bool?
  }
  // One content chunk of a replayed session turn (same kinds a live run streams).
  public struct RunHistoryChunk: Sendable, Equatable, Codable {
    public let kind: String; public let text: String
    public init(kind: String, text: String) { self.kind = kind; self.text = text }
  }
  // One turn of a session's real conversation: the prompt + assistant content.
  // `runId` is the Scry run id on structured turn pages (nil for transcript-only
  // turns, legacy snapshots and older hosts). It lets a device recognize its own
  // archived run; it is never derived from prompt text.
  // G6: `discardedAt` marks a turn 倒回对话 removed. It is optional and additive, so a host that predates
  // it sends nothing and an older client ignores the key; a client that knows it skips the turn.
  public struct RunHistoryTurn: Sendable, Equatable, Codable {
    public let runId: String?; public let userText: String; public let items: [RunHistoryChunk]
    public let discardedAt: Int?
    public init(runId: String? = nil, userText: String, items: [RunHistoryChunk], discardedAt: Int? = nil) {
      self.runId = runId; self.userText = userText; self.items = items; self.discardedAt = discardedAt
    }
  }
  // A single chunk of the assistant's REAL streamed output content (masked +
  // bounded host-side). kind ∈ output|reasoning|tool|tool_result|truncated.
  // This is trace-derived CONTENT, not canonical usage; tokens/cost stay on the
  // ledger `result` event, never re-derived from here.
  public struct RunOutputChunk: Sendable, Equatable, Codable {
    public let seq: Int; public let at: Int; public let runId: String; public let kind: String; public let text: String
  }
  public struct RunOutputPage: Sendable, Equatable { public let chunks: [RunOutputChunk]; public let cursor: Int }
  public struct RunHistoryPage: Sendable, Equatable, Codable {
    public let dataBase64: String; public let cursor: Int; public let totalBytes: Int
    public let hasMore: Bool; public let snapshot: String
    // "deflate": pages are raw DEFLATE of the snapshot bytes (`rawBytes` long
    // once inflated); `snapshot` still hashes the inflated bytes.
    public let encoding: String?
    public let rawBytes: Int?
  }
  /// D6/G7: the host serves the newest 10 turns, then 40 turns per older page. The device validates
  /// against the same budget instead of a local guess, so a wider page is refused rather than shown.
  public enum HistoryPageBudget {
    public static let firstPageTurns = 10
    public static let olderPageTurns = 40
  }
  public struct RunHistoryBackgroundTask: Sendable, Equatable, Codable {
    public let name: String; public let kind: String
    public init(name: String, kind: String) { self.name = name; self.kind = kind }
  }

  public struct RunHistoryBackground: Sendable, Equatable, Codable {
    /// The host attaches a background summary only for Providers that report
    /// native background work; `source` names that Provider. The iOS history
    /// loader uses the same list to decide whether a missing first-page summary
    /// is worth fetching separately.
    private static let providerIds: Set<String> = ["pi", "rotom"]
    public static func supports(providerId: String) -> Bool { providerIds.contains(providerId) }
    public let source: String; public let state: String; public let count: Int
    public let tasks: [RunHistoryBackgroundTask]; public let truncated: Bool
    public init(source: String, state: String, count: Int, tasks: [RunHistoryBackgroundTask], truncated: Bool) {
      self.source = source; self.state = state; self.count = count; self.tasks = tasks; self.truncated = truncated
    }
    public func validate() throws {
      guard Self.providerIds.contains(source), ["working", "waiting", "inactive"].contains(state),
            count >= 0, count <= 32, count >= tasks.count, tasks.count <= 8 else { throw ProbeError.unexpectedReply }
      for task in tasks {
        guard !task.name.isEmpty, task.name.count <= 80,
              ["subagent", "command", "workflow", "step"].contains(task.kind) else { throw ProbeError.unexpectedReply }
      }
    }
  }

  public struct RunHistoryTurnsPage: Sendable, Equatable, Codable {
    // The host's snapshot is a signed source-version token, not a display id:
    // `<archive>:<transcript>:<active 0|1>:<active revision>:<native revision>:<signature>`
    // = 4*64 + 1 + 32 hex chars + 5 ':' = 294. A 256-byte bound rejected every
    // real session-scope page, so the device could only ever paint the 2-turn
    // preview. The bound is a framing guard; integrity stays in the signature.
    public static let maxHistorySnapshotBytes = 512
    public let turns: [RunHistoryTurn]; public let offset: Int; public let totalTurns: Int
    public let hasOlder: Bool; public let snapshot: String; public let source: String; public let completeness: String
    public let pageComplete: Bool?
    public let sourceWarning: String?
    public let background: RunHistoryBackground?
    public init(turns: [RunHistoryTurn], offset: Int, totalTurns: Int, hasOlder: Bool,
                snapshot: String, source: String, completeness: String, sourceWarning: String? = nil,
                background: RunHistoryBackground? = nil, pageComplete: Bool? = nil) {
      self.turns = turns; self.offset = offset; self.totalTurns = totalTurns; self.hasOlder = hasOlder
      self.snapshot = snapshot; self.source = source; self.completeness = completeness; self.sourceWarning = sourceWarning
      self.pageComplete = pageComplete
      self.background = background
    }
    /// G6: what the transcript actually shows. A discarded turn keeps its slot on the wire so the host's
    /// offsets stay stable, and every reader paints only the turns the conversation still has.
    public var visibleTurns: [RunHistoryTurn] { turns.filter { $0.discardedAt == nil } }
    public func validate() throws {
      try background?.validate()
      guard offset >= 0, totalTurns >= offset, turns.count <= totalTurns - offset,
            !turns.contains(where: { ($0.discardedAt ?? 0) < 0 }),
            hasOlder == (offset > 0), !snapshot.isEmpty, snapshot.utf8.count <= Self.maxHistorySnapshotBytes,
            ["active_memory", "indexed_archive", "index_rebuild", "monolithic", "claude_transcript", "pi_native", "rotom_native", "managed_conversation"].contains(source),
            sourceWarning == nil || sourceWarning == "native_unavailable",
            ["partial", "complete"].contains(completeness),
            pageComplete == nil || (pageComplete == true && source == "managed_conversation" && turns.count < totalTurns),
            completeness != "complete" || (offset == 0 && turns.count == totalTurns && source != "active_memory") else {
        throw ProbeError.unexpectedReply
      }
    }
    func validated(before: Int?, limit: Int, expectedSnapshot: String?, managed: Bool = false) throws -> Self {
      try validate()
      guard (source == "managed_conversation") == managed, turns.count <= limit, offset + turns.count == (before ?? totalTurns),
            expectedSnapshot == nil || expectedSnapshot == snapshot else { throw ProbeError.unexpectedReply }
      return self
    }
    /// D6/G7: a page read below a `d6:` cursor is not the newest page, so it cannot reach
    /// `totalTurns`. It is accepted only when it is entirely older than the newest turns and within
    /// the older-page budget; the host still owns which turns a cursor names.
    func validatedOlder(limit: Int, expectedSnapshot: String?) throws -> Self {
      try validate()
      guard source != "managed_conversation", turns.count <= limit, offset + turns.count <= totalTurns, offset + turns.count != totalTurns,
            expectedSnapshot == nil || expectedSnapshot == snapshot else { throw ProbeError.unexpectedReply }
      return self
    }
  }
  public struct RunHistoryPreviewItem: Sendable, Equatable, Codable {
    public let kind: String; public let text: String; public let truncated: Bool
    public init(kind: String, text: String, truncated: Bool) { self.kind = kind; self.text = text; self.truncated = truncated }
  }
  public struct RunHistoryPreviewTurn: Sendable, Equatable, Codable {
    public let userText: String; public let userTextTruncated: Bool
    public let items: [RunHistoryPreviewItem]; public let truncated: Bool
    public init(userText: String, userTextTruncated: Bool, items: [RunHistoryPreviewItem], truncated: Bool) {
      self.userText = userText; self.userTextTruncated = userTextTruncated; self.items = items; self.truncated = truncated
    }
  }
  public struct RunHistoryVersion: Sendable, Equatable, Codable {
    public let version: String
    public let readMode: String
  }
  public struct RunHistoryPreview: Sendable, Equatable, Codable {
    public let status: String; public let reason: String?; public let source: String?
    public let turns: [RunHistoryPreviewTurn]; public let partial: Bool?; public let truncated: Bool?; public let bytes: Int?
    public var available: Bool { status == "available" }
    public init(source: String, turns: [RunHistoryPreviewTurn], truncated: Bool, bytes: Int) {
      status = "available"; reason = nil; self.source = source; self.turns = turns
      partial = true; self.truncated = truncated; self.bytes = bytes
    }
    private enum CodingKeys: String, CodingKey { case status, reason, source, turns, partial, truncated, bytes }
    public init(from decoder: Decoder) throws {
      let container = try decoder.container(keyedBy: CodingKeys.self)
      status = try container.decode(String.self, forKey: .status)
      reason = try container.decodeIfPresent(String.self, forKey: .reason)
      source = try container.decodeIfPresent(String.self, forKey: .source)
      partial = try container.decodeIfPresent(Bool.self, forKey: .partial)
      truncated = try container.decodeIfPresent(Bool.self, forKey: .truncated)
      bytes = try container.decodeIfPresent(Int.self, forKey: .bytes)
      switch status {
      case "available":
        turns = try container.decode([RunHistoryPreviewTurn].self, forKey: .turns)
        guard partial == true, source != nil, bytes != nil, truncated != nil else {
          throw DecodingError.dataCorruptedError(forKey: .status, in: container, debugDescription: "Incomplete available preview")
        }
      case "unavailable":
        guard reason != nil else {
          throw DecodingError.dataCorruptedError(forKey: .reason, in: container, debugDescription: "Unavailable preview requires reason")
        }
        turns = []
      default:
        throw DecodingError.dataCorruptedError(forKey: .status, in: container, debugDescription: "Unknown preview status")
      }
    }
  }


}
