import Foundation

// Wire models for the shared Fleet contract (src/shared/fleet.ts). The phone
// sends a FleetRequest verbatim under `{op:"fleet", request:...}` and decodes
// the host's `{fleet: ...}` reply. Host-reported values stay authoritative;
// nothing here invents schedules, runs, machines or notifications.

enum FleetLimits {
  static let maxName = 200
  static let maxPromptBytes = 64 * 1024
  static let minIntervalMs: Int64 = 1_000
  static let maxModelFallbacks = 7
  static let maxMachineIds = 64
  static let maxDependencies = 32
  static let maxPathMappings = 64
  static let maxRepository = 1024
  static let maxBranch = 240
  static let maxPath = 1024
  static let maxClientRequestId = 200
  static let maxCron = 128
  static let maxTimezone = 64
  static let scheduleListDefaultLimit = 50
  static let scheduleListMaxLimit = 100
  static let historyDefaultLimit = 50
  static let historyMaxLimit = 100
  static let notificationDefaultLimit = 50
  static let notificationMaxLimit = 100
  static let maxNotificationIds = 100
  static let sessionReadDefaultLimit = 20
  static let sessionReadMaxLimit = 50
  static let sessionReadDefaultChars = 2_000
  static let sessionReadMaxChars = 8_000
  static let providerIds = ["claude", "codex", "qoder", "opencode", "pi", "rotom", "antigravity"]
}

enum ScheduleState: String, Codable, Equatable, Sendable {
  case active, paused, completed
}

enum ScheduleStateInput: String, Codable, Equatable, Sendable {
  case active, paused
}

enum FleetOverlapPolicy: String, Codable, Equatable, Sendable {
  case skip
  case queueOnce = "queue_once"
}

enum FleetNotificationPolicy: String, Codable, Equatable, Sendable, CaseIterable {
  case always, failure, agent, never
}

enum FleetNotificationChannel: String, Codable, Equatable, Sendable, CaseIterable {
  case desktop, iphone, center
}

enum FleetRunStatus: String, Codable, Equatable, Sendable {
  case pending, starting, running, succeeded, failed, stopped, skipped, unknown
  var isLive: Bool { self == .pending || self == .starting || self == .running }
  var isTerminal: Bool { !isLive && self != .unknown }
}

enum FleetRunAction: Equatable, Sendable { case start, stop }

enum FleetMachineAvailability: String, Codable, Equatable, Sendable {
  case available, busy, offline, unauthorized, unknown

  init(from decoder: Decoder) throws {
    let raw = try decoder.singleValueContainer().decode(String.self)
    self = FleetMachineAvailability(rawValue: raw) ?? .unknown
  }
}

enum FleetMachineProviderAvailability: String, Codable, Equatable, Sendable {
  case ready, authRequired = "auth_required", unavailable, unknown

  init(from decoder: Decoder) throws {
    let raw = try decoder.singleValueContainer().decode(String.self)
    self = FleetMachineProviderAvailability(rawValue: raw) ?? .unknown
  }
}

enum FormatError: Error, Equatable {
  case invalidRequest(String)
}

struct FleetModelChoice: Codable, Equatable, Sendable {
  var provider: String
  var model: String
  var effort: String?

  init(provider: String, model: String, effort: String? = nil) {
    self.provider = provider
    self.model = model
    self.effort = effort
  }
}

struct FleetModelPlan: Codable, Equatable, Sendable {
  var preferred: FleetModelChoice
  var fallbacks: [FleetModelChoice]

  init(preferred: FleetModelChoice, fallbacks: [FleetModelChoice] = []) {
    self.preferred = preferred
    self.fallbacks = fallbacks
  }

  private enum CodingKeys: String, CodingKey { case preferred, fallbacks }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    preferred = try c.decode(FleetModelChoice.self, forKey: .preferred)
    fallbacks = try c.decodeIfPresent([FleetModelChoice].self, forKey: .fallbacks) ?? []
  }
}

struct ScheduleNotification: Codable, Equatable, Sendable {
  var policy: FleetNotificationPolicy
  var channels: [FleetNotificationChannel]
}

enum ScheduleTrigger: Equatable, Sendable {
  case once(at: Int64)
  case interval(everyMs: Int64, anchorAt: Int64)
  case cron(expression: String, timezone: String)
}

extension ScheduleTrigger: Codable {
  private enum CodingKeys: String, CodingKey { case kind, at, everyMs, anchorAt, expression, timezone }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let kind = try c.decode(String.self, forKey: .kind)
    switch kind {
    case "once":
      self = .once(at: try c.decode(Int64.self, forKey: .at))
    case "interval":
      self = .interval(everyMs: try c.decode(Int64.self, forKey: .everyMs),
                       anchorAt: try c.decode(Int64.self, forKey: .anchorAt))
    case "cron":
      self = .cron(expression: try c.decode(String.self, forKey: .expression),
                   timezone: try c.decode(String.self, forKey: .timezone))
    default:
      throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "unknown trigger kind")
    }
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case let .once(at):
      try c.encode("once", forKey: .kind)
      try c.encode(at, forKey: .at)
    case let .interval(everyMs, anchorAt):
      try c.encode("interval", forKey: .kind)
      try c.encode(everyMs, forKey: .everyMs)
      try c.encode(anchorAt, forKey: .anchorAt)
    case let .cron(expression, timezone):
      try c.encode("cron", forKey: .kind)
      try c.encode(expression, forKey: .expression)
      try c.encode(timezone, forKey: .timezone)
    }
  }
}

enum ScheduleWorkspace: Equatable, Sendable {
  case gitRepo(repository: String, branch: String?, paths: [String: String]?)
  case machinePaths(paths: [String: String], branch: String?)
}

extension ScheduleWorkspace: Codable {
  private enum CodingKeys: String, CodingKey { case kind, repository, branch, paths }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let kind = try c.decode(String.self, forKey: .kind)
    let branch = try c.decodeIfPresent(String.self, forKey: .branch)
    switch kind {
    case "git_repo":
      self = .gitRepo(repository: try c.decode(String.self, forKey: .repository), branch: branch,
                      paths: try c.decodeIfPresent([String: String].self, forKey: .paths))
    case "machine_paths":
      self = .machinePaths(paths: try c.decode([String: String].self, forKey: .paths), branch: branch)
    default:
      throw DecodingError.dataCorruptedError(forKey: .kind, in: c, debugDescription: "unknown workspace kind")
    }
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case let .gitRepo(repository, branch, paths):
      try c.encode("git_repo", forKey: .kind)
      try c.encode(repository, forKey: .repository)
      try c.encodeIfPresent(branch, forKey: .branch)
      // An empty mapping is rejected by the host; omit it instead.
      if let paths, !paths.isEmpty { try c.encode(paths, forKey: .paths) }
    case let .machinePaths(paths, branch):
      try c.encode("machine_paths", forKey: .kind)
      try c.encode(paths, forKey: .paths)
      try c.encodeIfPresent(branch, forKey: .branch)
    }
  }
}

enum SchedulePlacement: Equatable, Sendable {
  case auto
  case prefer(machineIds: [String])
  case fixed(machineIds: [String])

  var mode: String {
    switch self {
    case .auto: return "auto"
    case .prefer: return "prefer"
    case .fixed: return "fixed"
    }
  }

  var machineIds: [String] {
    switch self {
    case .auto: return []
    case let .prefer(machineIds), let .fixed(machineIds): return machineIds
    }
  }
}

extension SchedulePlacement: Codable {
  private enum CodingKeys: String, CodingKey { case mode, machineIds }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let mode = try c.decode(String.self, forKey: .mode)
    switch mode {
    case "auto":
      self = .auto
    case "prefer":
      self = .prefer(machineIds: try c.decode([String].self, forKey: .machineIds))
    case "fixed":
      self = .fixed(machineIds: try c.decode([String].self, forKey: .machineIds))
    default:
      throw DecodingError.dataCorruptedError(forKey: .mode, in: c, debugDescription: "unknown placement mode")
    }
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encode(mode, forKey: .mode)
    switch self {
    case .auto: break
    case let .prefer(machineIds), let .fixed(machineIds):
      try c.encode(machineIds, forKey: .machineIds)
    }
  }
}

struct ScheduleDraft: Codable, Equatable, Sendable {
  var name: String
  var prompt: String
  var trigger: ScheduleTrigger
  var workspace: ScheduleWorkspace
  var placement: SchedulePlacement
  var strict: Bool
  var models: FleetModelPlan
  var notification: ScheduleNotification
  var overlap: FleetOverlapPolicy
  var dependsOn: [String]

  private enum CodingKeys: String, CodingKey {
    case name, prompt, trigger, workspace, placement, strict, models, notification, overlap, dependsOn
  }

  init(name: String, prompt: String, trigger: ScheduleTrigger, workspace: ScheduleWorkspace,
       placement: SchedulePlacement, strict: Bool, models: FleetModelPlan,
       notification: ScheduleNotification, overlap: FleetOverlapPolicy, dependsOn: [String]) {
    self.name = name
    self.prompt = prompt
    self.trigger = trigger
    self.workspace = workspace
    self.placement = placement
    self.strict = strict
    self.models = models
    self.notification = notification
    self.overlap = overlap
    self.dependsOn = dependsOn
  }

  // The host fills these defaults when omitted; a schedule read back is always
  // complete, but tolerating an omitted optional keeps older/newer hosts usable.
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    name = try c.decode(String.self, forKey: .name)
    prompt = try c.decode(String.self, forKey: .prompt)
    trigger = try c.decode(ScheduleTrigger.self, forKey: .trigger)
    workspace = try c.decode(ScheduleWorkspace.self, forKey: .workspace)
    placement = try c.decodeIfPresent(SchedulePlacement.self, forKey: .placement) ?? .auto
    strict = try c.decodeIfPresent(Bool.self, forKey: .strict) ?? false
    models = try c.decode(FleetModelPlan.self, forKey: .models)
    notification = try c.decodeIfPresent(ScheduleNotification.self, forKey: .notification)
      ?? ScheduleNotification(policy: .failure, channels: [.center])
    overlap = try c.decodeIfPresent(FleetOverlapPolicy.self, forKey: .overlap) ?? .skip
    dependsOn = try c.decodeIfPresent([String].self, forKey: .dependsOn) ?? []
  }
}

struct SchedulePatch: Equatable, Sendable {
  var name: String?
  var prompt: String?
  var trigger: ScheduleTrigger?
  var workspace: ScheduleWorkspace?
  var placement: SchedulePlacement?
  var strict: Bool?
  var models: FleetModelPlan?
  var notification: ScheduleNotification?
  var overlap: FleetOverlapPolicy?
  var dependsOn: [String]?
  var state: ScheduleStateInput?

  var isEmpty: Bool {
    name == nil && prompt == nil && trigger == nil && workspace == nil && placement == nil && strict == nil
      && models == nil && notification == nil && overlap == nil && dependsOn == nil && state == nil
  }

  static func draft(_ draft: ScheduleDraft) -> SchedulePatch {
    SchedulePatch(name: draft.name, prompt: draft.prompt, trigger: draft.trigger, workspace: draft.workspace,
                  placement: draft.placement, strict: draft.strict, models: draft.models,
                  notification: draft.notification, overlap: draft.overlap, dependsOn: draft.dependsOn, state: nil)
  }

  static func state(_ state: ScheduleStateInput) -> SchedulePatch {
    SchedulePatch(state: state)
  }

  var isStateOnly: Bool {
    state != nil && name == nil && prompt == nil && trigger == nil && workspace == nil && placement == nil
      && strict == nil && models == nil && notification == nil && overlap == nil && dependsOn == nil
  }
}

extension SchedulePatch: Encodable {
  private enum CodingKeys: String, CodingKey {
    case name, prompt, trigger, workspace, placement, strict, models, notification, overlap, dependsOn, state
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encodeIfPresent(name, forKey: .name)
    try c.encodeIfPresent(prompt, forKey: .prompt)
    try c.encodeIfPresent(trigger, forKey: .trigger)
    try c.encodeIfPresent(workspace, forKey: .workspace)
    try c.encodeIfPresent(placement, forKey: .placement)
    try c.encodeIfPresent(strict, forKey: .strict)
    try c.encodeIfPresent(models, forKey: .models)
    try c.encodeIfPresent(notification, forKey: .notification)
    try c.encodeIfPresent(overlap, forKey: .overlap)
    try c.encodeIfPresent(dependsOn, forKey: .dependsOn)
    try c.encodeIfPresent(state, forKey: .state)
  }
}

struct FleetOrigin: Decodable, Equatable, Sendable {
  let kind: String
  let surface: String?
  let machineId: String?
  let sessionKey: String?
  let scheduleId: String?
  let runId: String?

  init(kind: String, surface: String? = nil, machineId: String? = nil, sessionKey: String? = nil,
       scheduleId: String? = nil, runId: String? = nil) {
    self.kind = kind
    self.surface = surface
    self.machineId = machineId
    self.sessionKey = sessionKey
    self.scheduleId = scheduleId
    self.runId = runId
  }
}

struct FleetSchedule: Decodable, Equatable, Identifiable, Sendable {
  let id: String
  let state: ScheduleState
  let revision: Int
  let origin: FleetOrigin
  let createdAt: Int64
  let updatedAt: Int64
  let nextRunAt: Int64?
  let draft: ScheduleDraft

  var name: String { draft.name }

  private enum CodingKeys: String, CodingKey {
    case id, state, revision, origin, createdAt, updatedAt, nextRunAt
  }

  init(id: String, state: ScheduleState, revision: Int, origin: FleetOrigin, createdAt: Int64,
       updatedAt: Int64, nextRunAt: Int64?, draft: ScheduleDraft) {
    self.id = id
    self.state = state
    self.revision = revision
    self.origin = origin
    self.createdAt = createdAt
    self.updatedAt = updatedAt
    self.nextRunAt = nextRunAt
    self.draft = draft
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    state = try c.decode(ScheduleState.self, forKey: .state)
    revision = try c.decode(Int.self, forKey: .revision)
    origin = try c.decodeIfPresent(FleetOrigin.self, forKey: .origin) ?? FleetOrigin(kind: "unknown")
    createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
    updatedAt = try c.decodeIfPresent(Int64.self, forKey: .updatedAt) ?? 0
    nextRunAt = try c.decodeIfPresent(Int64.self, forKey: .nextRunAt)
    draft = try ScheduleDraft(from: decoder)
  }
}

struct FleetScheduleRun: Decodable, Equatable, Identifiable, Sendable {
  let id: String
  let scheduleId: String
  let scheduleRevision: Int?
  let trigger: String
  let status: FleetRunStatus
  let scheduledFor: Int64
  let queuedFromRunId: String?
  let dependencyRunId: String?
  let createdAt: Int64
  let startedAt: Int64?
  let endedAt: Int64?
  let machineId: String?
  let machineReason: String?
  let sessionKey: String?
  let runId: String?
  let model: FleetModelChoice?
  var stopReason: String?
  let error: String?
  let clientRequestId: String?
  let origin: FleetOrigin

  // An unknown run can carry the time of the failed check. A stop request
  // records its reason before the host has confirmed the actual outcome.
  var confirmedEndedAt: Int64? { status.isTerminal ? endedAt : nil }
  var confirmedStopReason: String? { status == .stopped ? stopReason : nil }
  var stopPending: Bool { !status.isTerminal && stopReason != nil }

  func matchesManualStart(scheduleId: String, clientRequestId: String) -> Bool {
    !id.isEmpty && self.scheduleId == scheduleId && self.clientRequestId == clientRequestId &&
      trigger == "manual" && origin.kind == "user" && origin.surface == "iphone"
  }

  private enum CodingKeys: String, CodingKey {
    case id, scheduleId, scheduleRevision, trigger, status, scheduledFor, queuedFromRunId, dependencyRunId
    case createdAt, startedAt, endedAt, machineId, machineReason, sessionKey, runId, model
    case stopReason, error, clientRequestId, origin
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    scheduleId = try c.decode(String.self, forKey: .scheduleId)
    scheduleRevision = try c.decodeIfPresent(Int.self, forKey: .scheduleRevision)
    trigger = try c.decodeIfPresent(String.self, forKey: .trigger) ?? "scheduled"
    status = try c.decode(FleetRunStatus.self, forKey: .status)
    scheduledFor = try c.decodeIfPresent(Int64.self, forKey: .scheduledFor) ?? 0
    queuedFromRunId = try c.decodeIfPresent(String.self, forKey: .queuedFromRunId)
    dependencyRunId = try c.decodeIfPresent(String.self, forKey: .dependencyRunId)
    createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
    startedAt = try c.decodeIfPresent(Int64.self, forKey: .startedAt)
    endedAt = try c.decodeIfPresent(Int64.self, forKey: .endedAt)
    machineId = try c.decodeIfPresent(String.self, forKey: .machineId)
    machineReason = try c.decodeIfPresent(String.self, forKey: .machineReason)
    sessionKey = try c.decodeIfPresent(String.self, forKey: .sessionKey)
    runId = try c.decodeIfPresent(String.self, forKey: .runId)
    model = try c.decodeIfPresent(FleetModelChoice.self, forKey: .model)
    stopReason = try c.decodeIfPresent(String.self, forKey: .stopReason)
    error = try c.decodeIfPresent(String.self, forKey: .error)
    clientRequestId = try c.decodeIfPresent(String.self, forKey: .clientRequestId)
    origin = try c.decodeIfPresent(FleetOrigin.self, forKey: .origin) ?? FleetOrigin(kind: "unknown")
  }
}

struct FleetMachineSummary: Decodable, Equatable, Identifiable, Sendable {
  let id: String
  let name: String
  let platform: String
  let availability: FleetMachineAvailability
  let paired: Bool
  let lastSeenAt: Int64?

  private enum CodingKeys: String, CodingKey { case id, name, platform, availability, paired, lastSeenAt }

  init(id: String, name: String, platform: String, availability: FleetMachineAvailability,
       paired: Bool, lastSeenAt: Int64?) {
    self.id = id
    self.name = name
    self.platform = platform
    self.availability = availability
    self.paired = paired
    self.lastSeenAt = lastSeenAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    name = try c.decode(String.self, forKey: .name)
    platform = try c.decodeIfPresent(String.self, forKey: .platform) ?? "unknown"
    availability = try c.decodeIfPresent(FleetMachineAvailability.self, forKey: .availability) ?? .unknown
    paired = try c.decodeIfPresent(Bool.self, forKey: .paired) ?? false
    lastSeenAt = try c.decodeIfPresent(Int64.self, forKey: .lastSeenAt)
  }
}

struct FleetMachineProviderStatus: Decodable, Equatable, Sendable {
  let providerId: String
  let availability: FleetMachineProviderAvailability
  let models: [String]?

  private enum CodingKeys: String, CodingKey { case providerId, availability, models }

  init(providerId: String, availability: FleetMachineProviderAvailability, models: [String]?) {
    self.providerId = providerId
    self.availability = availability
    self.models = models
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    providerId = try c.decode(String.self, forKey: .providerId)
    availability = try c.decodeIfPresent(FleetMachineProviderAvailability.self, forKey: .availability) ?? .unknown
    models = try c.decodeIfPresent([String].self, forKey: .models)
  }
}

struct FleetMachineSelection: Decodable, Equatable, Sendable {
  let machineId: String
  let reason: String
  let placementMode: String
  let candidates: [String]
  let selectedAt: Int64
}

struct FleetMachineRejection: Decodable, Equatable, Sendable {
  let machineId: String
  let reason: String
}

struct FleetMachineSelectionResult: Decodable, Equatable, Sendable {
  let selection: FleetMachineSelection?
  let rejected: [FleetMachineRejection]

  private enum CodingKeys: String, CodingKey { case selection, rejected }

  init(selection: FleetMachineSelection?, rejected: [FleetMachineRejection]) {
    self.selection = selection
    self.rejected = rejected
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    selection = try c.decodeIfPresent(FleetMachineSelection.self, forKey: .selection)
    rejected = try c.decodeIfPresent([FleetMachineRejection].self, forKey: .rejected) ?? []
  }
}

struct FleetNotification: Decodable, Equatable, Identifiable, Sendable {
  let id: String
  let kind: String
  let severity: String
  let title: String
  let body: String
  let scheduleId: String?
  let runId: String?
  let sessionKey: String?
  let channels: [FleetNotificationChannel]
  let createdAt: Int64
  let readAt: Int64?

  var isUnread: Bool { readAt == nil }

  private enum CodingKeys: String, CodingKey {
    case id, kind, severity, title, body, scheduleId, runId, sessionKey, channels, createdAt, readAt
  }

  init(id: String, kind: String, severity: String, title: String, body: String, scheduleId: String?,
       runId: String?, sessionKey: String?, channels: [FleetNotificationChannel], createdAt: Int64,
       readAt: Int64?) {
    self.id = id
    self.kind = kind
    self.severity = severity
    self.title = title
    self.body = body
    self.scheduleId = scheduleId
    self.runId = runId
    self.sessionKey = sessionKey
    self.channels = channels
    self.createdAt = createdAt
    self.readAt = readAt
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "system"
    severity = try c.decodeIfPresent(String.self, forKey: .severity) ?? "info"
    title = try c.decode(String.self, forKey: .title)
    body = try c.decodeIfPresent(String.self, forKey: .body) ?? ""
    scheduleId = try c.decodeIfPresent(String.self, forKey: .scheduleId)
    runId = try c.decodeIfPresent(String.self, forKey: .runId)
    sessionKey = try c.decodeIfPresent(String.self, forKey: .sessionKey)
    channels = try c.decodeIfPresent([FleetNotificationChannel].self, forKey: .channels) ?? []
    createdAt = try c.decodeIfPresent(Int64.self, forKey: .createdAt) ?? 0
    readAt = try c.decodeIfPresent(Int64.self, forKey: .readAt)
  }
}

struct FleetSessionSummary: Decodable, Equatable, Sendable {
  let sessionKey: String
  let title: String?
  let provider: String?
  let profile: String?
  let cwd: String?
  let activeRunId: String?
  let status: String
  let machineId: String?

  private enum CodingKeys: String, CodingKey {
    case sessionKey, title, provider, profile, cwd, activeRunId, status, machineId
  }

  init(sessionKey: String, title: String?, provider: String?, profile: String?, cwd: String?,
       activeRunId: String?, status: String, machineId: String?) {
    self.sessionKey = sessionKey
    self.title = title
    self.provider = provider
    self.profile = profile
    self.cwd = cwd
    self.activeRunId = activeRunId
    self.status = status
    self.machineId = machineId
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    sessionKey = try c.decode(String.self, forKey: .sessionKey)
    title = try c.decodeIfPresent(String.self, forKey: .title)
    provider = try c.decodeIfPresent(String.self, forKey: .provider)
    profile = try c.decodeIfPresent(String.self, forKey: .profile)
    cwd = try c.decodeIfPresent(String.self, forKey: .cwd)
    activeRunId = try c.decodeIfPresent(String.self, forKey: .activeRunId)
    status = try c.decodeIfPresent(String.self, forKey: .status) ?? "unknown"
    machineId = try c.decodeIfPresent(String.self, forKey: .machineId)
  }
}

struct FleetSessionItem: Decodable, Equatable, Identifiable, Sendable {
  let itemId: String
  let seq: Int
  let ordinal: Int
  let author: String
  let origin: String
  let delivery: String
  let outcome: String?
  let text: String
  let textTruncated: Bool
  let nextTextOffset: Int?

  var id: String { itemId }

  private enum CodingKeys: String, CodingKey {
    case itemId, seq, ordinal, author, origin, delivery, outcome, text, textTruncated, nextTextOffset
  }

  init(itemId: String, seq: Int, ordinal: Int, author: String, origin: String, delivery: String,
       outcome: String?, text: String, textTruncated: Bool = false, nextTextOffset: Int? = nil) {
    self.itemId = itemId
    self.seq = seq
    self.ordinal = ordinal
    self.author = author
    self.origin = origin
    self.delivery = delivery
    self.outcome = outcome
    self.text = text
    self.textTruncated = textTruncated
    self.nextTextOffset = nextTextOffset
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    itemId = try c.decode(String.self, forKey: .itemId)
    seq = try c.decode(Int.self, forKey: .seq)
    ordinal = try c.decodeIfPresent(Int.self, forKey: .ordinal) ?? 0
    author = try c.decodeIfPresent(String.self, forKey: .author) ?? "unavailable"
    origin = try c.decodeIfPresent(String.self, forKey: .origin) ?? "system"
    delivery = try c.decodeIfPresent(String.self, forKey: .delivery) ?? ""
    outcome = try c.decodeIfPresent(String.self, forKey: .outcome)
    text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
    textTruncated = try c.decodeIfPresent(Bool.self, forKey: .textTruncated) ?? false
    nextTextOffset = try c.decodeIfPresent(Int.self, forKey: .nextTextOffset)
  }
}

struct FleetSessionReadPage: Decodable, Equatable, Sendable {
  let session: FleetSessionSummary
  let items: [FleetSessionItem]
  let nextSeq: Int?
  let hasMore: Bool

  private enum CodingKeys: String, CodingKey { case session, items, nextSeq, hasMore }

  init(session: FleetSessionSummary, items: [FleetSessionItem], nextSeq: Int?, hasMore: Bool) {
    self.session = session
    self.items = items
    self.nextSeq = nextSeq
    self.hasMore = hasMore
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    session = try c.decode(FleetSessionSummary.self, forKey: .session)
    items = try c.decodeIfPresent([FleetSessionItem].self, forKey: .items) ?? []
    nextSeq = try c.decodeIfPresent(Int.self, forKey: .nextSeq)
    hasMore = try c.decodeIfPresent(Bool.self, forKey: .hasMore) ?? false
  }
}

struct FleetSchedulePage: Decodable, Equatable, Sendable {
  let schedules: [FleetSchedule]
  let nextCursor: String?
  let total: Int
}

struct FleetScheduleRunPage: Decodable, Equatable, Sendable {
  let runs: [FleetScheduleRun]
  let nextCursor: String?
  let total: Int
}

struct FleetNotificationPage: Decodable, Equatable, Sendable {
  let notifications: [FleetNotification]
  let nextCursor: String?
  let total: Int
  let unread: Int
}

// Envelopes for the individual FleetOpResultMap entries.
struct FleetScheduleEnvelope: Decodable { let schedule: FleetSchedule }
struct FleetDeleteResult: Decodable, Equatable { let deleted: Bool; let scheduleId: String }
struct FleetScheduleRunEnvelope: Decodable { let run: FleetScheduleRun }
struct FleetMachinesEnvelope: Decodable { let machines: [FleetMachineSummary] }
struct FleetProvidersEnvelope: Decodable, Equatable { let providers: [FleetMachineProviderStatus]; let observedAt: Int64 }
struct FleetNotificationsEnvelope: Decodable { let notifications: [FleetNotification] }

enum FleetRequest: Equatable, Sendable {
  case scheduleList(state: String?, cursor: String?, limit: Int?)
  case scheduleGet(scheduleId: String)
  case scheduleCreate(clientRequestId: String, draft: ScheduleDraft)
  case scheduleUpdate(scheduleId: String, revision: Int, patch: SchedulePatch, clientRequestId: String)
  case scheduleDelete(scheduleId: String, revision: Int, clientRequestId: String)
  case scheduleRun(scheduleId: String, clientRequestId: String)
  case scheduleHistory(scheduleId: String, cursor: String?, limit: Int?)
  case scheduleStop(scheduleId: String, runId: String, clientRequestId: String)
  case machineList
  case machineProviders(machineId: String, refresh: Bool?)
  case machineSelect(placement: SchedulePlacement, workspace: ScheduleWorkspace?, models: FleetModelPlan?)
  case sessionRead(sessionKey: String, machineId: String?, view: String?, beforeSeq: Int?, afterSeq: Int?,
                   limit: Int?, maxCharsPerItem: Int?)
  case notificationList(unreadOnly: Bool?, cursor: String?, limit: Int?)
  case notificationRead(ids: [String])

  // Writes must not be replayed automatically; a lost reply is an unknown outcome.
  var isWrite: Bool {
    switch self {
    case .scheduleCreate, .scheduleUpdate, .scheduleDelete, .scheduleRun, .scheduleStop, .notificationRead:
      return true
    default:
      return false
    }
  }

  func encoded() throws -> Data {
    try validate()
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    return try encoder.encode(self)
  }

  private func validate() throws {
    func requireId(_ value: String, _ key: String) throws {
      guard !value.isEmpty, value.count <= 128 else { throw FormatError.invalidRequest("\(key) invalid") }
    }
    func requireClientRequest(_ value: String) throws {
      guard !value.isEmpty, value.count <= FleetLimits.maxClientRequestId else {
        throw FormatError.invalidRequest("clientRequestId invalid")
      }
    }
    func requireLimit(_ value: Int?, _ fallback: Int, _ max: Int) throws {
      if let value, !(1...max).contains(value) { throw FormatError.invalidRequest("limit out of range") }
      _ = fallback
    }
    func requireCursor(_ value: String?) throws {
      if let value, value.isEmpty || value.count > 512 { throw FormatError.invalidRequest("cursor invalid") }
    }
    switch self {
    case let .scheduleList(state, cursor, limit):
      if let state, !["active", "paused", "completed", "all"].contains(state) {
        throw FormatError.invalidRequest("state invalid")
      }
      try requireCursor(cursor)
      try requireLimit(limit, FleetLimits.scheduleListDefaultLimit, FleetLimits.scheduleListMaxLimit)
    case let .scheduleGet(scheduleId):
      try requireId(scheduleId, "scheduleId")
    case let .scheduleCreate(clientRequestId, draft):
      try requireClientRequest(clientRequestId)
      guard !draft.name.isEmpty, !draft.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            !draft.models.preferred.model.isEmpty else { throw FormatError.invalidRequest("draft incomplete") }
    case let .scheduleUpdate(scheduleId, revision, patch, clientRequestId):
      try requireId(scheduleId, "scheduleId")
      guard revision >= 0, !patch.isEmpty else { throw FormatError.invalidRequest("update invalid") }
      try requireClientRequest(clientRequestId)
    case let .scheduleDelete(scheduleId, revision, clientRequestId):
      try requireId(scheduleId, "scheduleId")
      guard revision >= 0 else { throw FormatError.invalidRequest("revision invalid") }
      try requireClientRequest(clientRequestId)
    case let .scheduleRun(scheduleId, clientRequestId):
      try requireId(scheduleId, "scheduleId")
      try requireClientRequest(clientRequestId)
    case let .scheduleHistory(scheduleId, cursor, limit):
      try requireId(scheduleId, "scheduleId")
      try requireCursor(cursor)
      try requireLimit(limit, FleetLimits.historyDefaultLimit, FleetLimits.historyMaxLimit)
    case let .scheduleStop(scheduleId, runId, clientRequestId):
      try requireId(scheduleId, "scheduleId")
      try requireId(runId, "runId")
      try requireClientRequest(clientRequestId)
    case .machineList:
      break
    case let .machineProviders(machineId, _):
      try requireId(machineId, "machineId")
    case let .machineSelect(placement, workspace, models):
      switch placement {
      case .auto: break
      case let .prefer(ids), let .fixed(ids):
        guard !ids.isEmpty, ids.count <= FleetLimits.maxMachineIds, Set(ids).count == ids.count else {
          throw FormatError.invalidRequest("placement machineIds invalid")
        }
      }
      if let workspace, case let .machinePaths(paths, _) = workspace {
        guard !paths.isEmpty, paths.count <= FleetLimits.maxPathMappings else {
          throw FormatError.invalidRequest("workspace paths invalid")
        }
      }
      if let models, models.fallbacks.count > FleetLimits.maxModelFallbacks {
        throw FormatError.invalidRequest("models fallbacks invalid")
      }
    case let .sessionRead(sessionKey, _, view, beforeSeq, afterSeq, limit, maxChars):
      guard !sessionKey.isEmpty, sessionKey.count <= 512 else { throw FormatError.invalidRequest("sessionKey invalid") }
      if let view, !["turns", "activity"].contains(view) { throw FormatError.invalidRequest("view invalid") }
      if beforeSeq != nil && afterSeq != nil { throw FormatError.invalidRequest("afterSeq and beforeSeq are exclusive") }
      try requireLimit(limit, FleetLimits.sessionReadDefaultLimit, FleetLimits.sessionReadMaxLimit)
      try requireLimit(maxChars, FleetLimits.sessionReadDefaultChars, FleetLimits.sessionReadMaxChars)
    case let .notificationList(_, cursor, limit):
      try requireCursor(cursor)
      try requireLimit(limit, FleetLimits.notificationDefaultLimit, FleetLimits.notificationMaxLimit)
    case let .notificationRead(ids):
      guard !ids.isEmpty, ids.count <= FleetLimits.maxNotificationIds, Set(ids).count == ids.count else {
        throw FormatError.invalidRequest("notification ids invalid")
      }
      for id in ids { try requireId(id, "notification id") }
    }
  }
}

extension FleetRequest: Encodable {
  private enum CodingKeys: String, CodingKey {
    case op, state, cursor, limit, scheduleId, clientRequestId, draft, revision, patch, runId
    case machineId, refresh, placement, workspace, models, sessionKey, view, beforeSeq, afterSeq, maxCharsPerItem
    case unreadOnly, ids
  }

  func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    switch self {
    case let .scheduleList(state, cursor, limit):
      try c.encode("schedule.list", forKey: .op)
      try c.encodeIfPresent(state, forKey: .state)
      try c.encodeIfPresent(cursor, forKey: .cursor)
      try c.encodeIfPresent(limit, forKey: .limit)
    case let .scheduleGet(scheduleId):
      try c.encode("schedule.get", forKey: .op)
      try c.encode(scheduleId, forKey: .scheduleId)
    case let .scheduleCreate(clientRequestId, draft):
      try c.encode("schedule.create", forKey: .op)
      try c.encode(clientRequestId, forKey: .clientRequestId)
      try c.encode(draft, forKey: .draft)
    case let .scheduleUpdate(scheduleId, revision, patch, clientRequestId):
      try c.encode("schedule.update", forKey: .op)
      try c.encode(scheduleId, forKey: .scheduleId)
      try c.encode(revision, forKey: .revision)
      try c.encode(patch, forKey: .patch)
      try c.encode(clientRequestId, forKey: .clientRequestId)
    case let .scheduleDelete(scheduleId, revision, clientRequestId):
      try c.encode("schedule.delete", forKey: .op)
      try c.encode(scheduleId, forKey: .scheduleId)
      try c.encode(revision, forKey: .revision)
      try c.encode(clientRequestId, forKey: .clientRequestId)
    case let .scheduleRun(scheduleId, clientRequestId):
      try c.encode("schedule.run", forKey: .op)
      try c.encode(scheduleId, forKey: .scheduleId)
      try c.encode(clientRequestId, forKey: .clientRequestId)
    case let .scheduleHistory(scheduleId, cursor, limit):
      try c.encode("schedule.history", forKey: .op)
      try c.encode(scheduleId, forKey: .scheduleId)
      try c.encodeIfPresent(cursor, forKey: .cursor)
      try c.encodeIfPresent(limit, forKey: .limit)
    case let .scheduleStop(scheduleId, runId, clientRequestId):
      try c.encode("schedule.stop", forKey: .op)
      try c.encode(scheduleId, forKey: .scheduleId)
      try c.encode(runId, forKey: .runId)
      try c.encode(clientRequestId, forKey: .clientRequestId)
    case .machineList:
      try c.encode("machine.list", forKey: .op)
    case let .machineProviders(machineId, refresh):
      try c.encode("machine.providers", forKey: .op)
      try c.encode(machineId, forKey: .machineId)
      try c.encodeIfPresent(refresh, forKey: .refresh)
    case let .machineSelect(placement, workspace, models):
      try c.encode("machine.select", forKey: .op)
      try c.encode(placement, forKey: .placement)
      try c.encodeIfPresent(workspace, forKey: .workspace)
      try c.encodeIfPresent(models, forKey: .models)
    case let .sessionRead(sessionKey, machineId, view, beforeSeq, afterSeq, limit, maxCharsPerItem):
      try c.encode("session.read", forKey: .op)
      try c.encode(sessionKey, forKey: .sessionKey)
      try c.encodeIfPresent(machineId, forKey: .machineId)
      try c.encodeIfPresent(view, forKey: .view)
      try c.encodeIfPresent(beforeSeq, forKey: .beforeSeq)
      try c.encodeIfPresent(afterSeq, forKey: .afterSeq)
      try c.encodeIfPresent(limit, forKey: .limit)
      try c.encodeIfPresent(maxCharsPerItem, forKey: .maxCharsPerItem)
    case let .notificationList(unreadOnly, cursor, limit):
      try c.encode("notification.list", forKey: .op)
      try c.encodeIfPresent(unreadOnly, forKey: .unreadOnly)
      try c.encodeIfPresent(cursor, forKey: .cursor)
      try c.encodeIfPresent(limit, forKey: .limit)
    case let .notificationRead(ids):
      try c.encode("notification.read", forKey: .op)
      try c.encode(ids, forKey: .ids)
    }
  }
}

enum FleetDecodeError: Error, Equatable {
  case invalidReply(String)
}

enum FleetDecode {
  static func decode<T: Decodable>(_ type: T.Type, _ data: Data) throws -> T {
    do { return try JSONDecoder().decode(type, from: data) }
    catch { throw FleetDecodeError.invalidReply(String(describing: error)) }
  }

  static func schedules(_ data: Data) throws -> FleetSchedulePage { try decode(FleetSchedulePage.self, data) }
  static func schedule(_ data: Data) throws -> FleetSchedule { try decode(FleetScheduleEnvelope.self, data).schedule }
  static func deleteResult(_ data: Data) throws -> FleetDeleteResult { try decode(FleetDeleteResult.self, data) }
  static func run(_ data: Data) throws -> FleetScheduleRun { try decode(FleetScheduleRunEnvelope.self, data).run }
  static func runs(_ data: Data, scheduleId: String) throws -> FleetScheduleRunPage {
    let page = try decode(FleetScheduleRunPage.self, data)
    guard page.runs.allSatisfy({ $0.scheduleId == scheduleId && !$0.id.isEmpty }) else {
      throw FleetDecodeError.invalidReply("unexpected history target")
    }
    return page
  }
  static func machines(_ data: Data) throws -> [FleetMachineSummary] { try decode(FleetMachinesEnvelope.self, data).machines }
  static func providers(_ data: Data) throws -> FleetProvidersEnvelope { try decode(FleetProvidersEnvelope.self, data) }
  static func selection(_ data: Data) throws -> FleetMachineSelectionResult {
    try decode(FleetMachineSelectionResult.self, data)
  }
  static func notifications(_ data: Data) throws -> FleetNotificationPage { try decode(FleetNotificationPage.self, data) }
  static func readNotifications(_ data: Data) throws -> [FleetNotification] {
    try decode(FleetNotificationsEnvelope.self, data).notifications
  }
  static func session(_ data: Data) throws -> FleetSessionReadPage { try decode(FleetSessionReadPage.self, data) }
}
