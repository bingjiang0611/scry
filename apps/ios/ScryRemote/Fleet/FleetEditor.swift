import Foundation
import RemoteTransport

// Editable projection of one schedule. It converts the host's trigger kinds
// (once / interval / cron) into the presets the phone offers and back, and
// validates the same limits the shared contract enforces before a request is
// sent. The host still re-validates every field.

enum FleetTriggerKind: String, CaseIterable, Identifiable, Sendable {
  case once, interval, daily, weekly, monthly, cron

  var id: String { rawValue }

  var title: String {
    switch self {
    case .once: return "单次"
    case .interval: return "间隔"
    case .daily: return "每天"
    case .weekly: return "每周"
    case .monthly: return "每月"
    case .cron: return "Cron"
    }
  }
}

enum FleetWorkspaceKind: String, CaseIterable, Identifiable, Sendable {
  case gitRepo = "git_repo"
  case machinePaths = "machine_paths"

  var id: String { rawValue }

  var title: String { self == .gitRepo ? "Git 仓库" : "机器路径" }
}

enum FleetPlacementMode: String, CaseIterable, Identifiable, Sendable {
  case auto, prefer, fixed

  var id: String { rawValue }

  var title: String {
    switch self {
    case .auto: return "自动"
    case .prefer: return "优先"
    case .fixed: return "固定"
    }
  }
}

enum FleetIntervalUnit: String, CaseIterable, Identifiable, Sendable {
  case milliseconds, seconds, minutes, hours, days

  var id: String { rawValue }

  var title: String {
    switch self {
    case .milliseconds: return "毫秒"
    case .seconds: return "秒"
    case .minutes: return "分钟"
    case .hours: return "小时"
    case .days: return "天"
    }
  }

  var milliseconds: Int64 {
    switch self {
    case .milliseconds: return 1
    case .seconds: return 1_000
    case .minutes: return 60_000
    case .hours: return 3_600_000
    case .days: return 86_400_000
    }
  }
}

struct FleetFallbackModel: Equatable, Sendable {
  var provider: String
  var model: String
  var effort: String

  init(provider: String, model: String, effort: String = "") {
    self.provider = provider
    self.model = model
    self.effort = effort
  }
}

struct FleetEditorIssue: Equatable, Sendable {
  let field: String
  let message: String
}

enum FleetEditorError: Error, Equatable {
  case invalid([FleetEditorIssue])
}

extension FleetSchedule {
  var canEdit: Bool { state != .completed }
}

struct FleetEditorState: Equatable, Sendable {
  var scheduleId: String?
  var revision: Int?

  var name: String = ""
  var prompt: String = ""

  var triggerKind: FleetTriggerKind = .cron {
    // Switching from a preset to raw Cron carries the preset's current time;
    // otherwise cronExpression keeps its initial default. Keep the host's exact
    // expression while the controls are untouched.
    didSet {
      guard triggerKind == .cron, oldValue != .cron else { return }
      switch oldValue {
      case .once, .interval, .cron:
        return
      default:
        break
      }
      let current = Self.detectCronPreset(cronExpression)
      if current?.kind == oldValue, current?.minute == minute, current?.hour == hour,
         current?.weekday == weeklyWeekday, current?.day == monthlyDay {
        return
      }
      switch oldValue {
      case .daily:
        cronExpression = Self.dailyCron(hour: hour, minute: minute)
      case .weekly:
        cronExpression = Self.weeklyCron(hour: hour, minute: minute, calendarWeekday: weeklyWeekday)
      case .monthly:
        cronExpression = Self.monthlyCron(hour: hour, minute: minute, day: monthlyDay)
      case .once, .interval, .cron:
        break
      }
    }
  }
  var onceAt: Date
  private var originalOnceAt: Int64?
  var intervalCount: Int = 30
  var intervalUnit: FleetIntervalUnit = .minutes
  var intervalAnchor: Date = Date()
  // Keep the host's exact interval and anchor while the controls are untouched:
  // the picker only shows whole units and the date picker only edits minutes.
  var intervalOriginalEveryMs: Int64?
  var intervalOriginalCount: Int = 0
  var intervalOriginalUnit: FleetIntervalUnit = .minutes
  var intervalAnchorOriginalMs: Int64?
  var intervalAnchorOriginalDate: Date?
  var hour: Int = 9
  var minute: Int = 0
  // Calendar weekday: 1 = Sunday ... 7 = Saturday; cron uses weekday - 1.
  var weeklyWeekday: Int = 2
  var monthlyDay: Int = 1
  var cronExpression: String = "0 9 * * *"
  var timezone: String = FleetEditorState.defaultTimezone()

  var workspaceKind: FleetWorkspaceKind = .gitRepo
  var repository: String = ""
  var branch: String = ""
  var paths: [String: String] = [:]

  var placementMode: FleetPlacementMode = .auto
  // `.prefer` sends these ids in priority order, so the editor keeps one
  // ordered list from load through toggle and save.
  var machineIds: [String] = []
  var strict: Bool = false
  var overlap: FleetOverlapPolicy = .skip

  var preferredProvider: String = FleetLimits.providerIds[0]
  var preferredModel: String = ""
  var preferredEffort: String = ""
  var fallbacks: [FleetFallbackModel] = []

  var notificationPolicy: FleetNotificationPolicy = .failure
  var notificationChannels: Set<FleetNotificationChannel> = [.center]

  var dependsOn: Set<String> = []

  var isEditing: Bool { scheduleId != nil }

  static func defaultTimezone() -> String {
    let current = TimeZone.current.identifier
    return TimeZone(identifier: current) != nil && isValidTimezoneCharacters(current) ? current : "UTC"
  }

  init(now: Date = Date()) {
    let future = now.addingTimeInterval(3_600)
    onceAt = Calendar.current.dateInterval(of: .minute, for: future)?.start ?? future
  }

  init(schedule: FleetSchedule) {
    self.init()
    scheduleId = schedule.id
    revision = schedule.revision
    let draft = schedule.draft
    name = draft.name
    prompt = draft.prompt
    applyTrigger(draft.trigger)
    switch draft.workspace {
    case let .gitRepo(repo, branch, paths):
      workspaceKind = .gitRepo
      repository = repo
      self.branch = branch ?? ""
      self.paths = paths ?? [:]
    case let .machinePaths(paths, branch):
      workspaceKind = .machinePaths
      repository = ""
      self.branch = branch ?? ""
      self.paths = paths
    }
    applyPlacement(draft.placement)
    strict = draft.strict
    overlap = draft.overlap
    preferredProvider = draft.models.preferred.provider
    preferredModel = draft.models.preferred.model
    preferredEffort = draft.models.preferred.effort ?? ""
    fallbacks = draft.models.fallbacks.map {
      FleetFallbackModel(provider: $0.provider, model: $0.model, effort: $0.effort ?? "")
    }
    notificationPolicy = draft.notification.policy
    notificationChannels = Set(draft.notification.channels)
    dependsOn = Set(draft.dependsOn)
  }

  private mutating func applyTrigger(_ trigger: ScheduleTrigger) {
    switch trigger {
    case let .once(at):
      triggerKind = .once
      originalOnceAt = at
      onceAt = Date(timeIntervalSince1970: Double(at) / 1000)
    case let .interval(everyMs, anchorAt):
      triggerKind = .interval
      let anchorDate = Date(timeIntervalSince1970: Double(anchorAt) / 1000)
      intervalAnchor = anchorDate
      let units: [FleetIntervalUnit] = [.days, .hours, .minutes, .seconds, .milliseconds]
      let unit = units.first(where: { everyMs % $0.milliseconds == 0 }) ?? .milliseconds
      intervalUnit = unit
      intervalCount = max(1, Int(everyMs / unit.milliseconds))
      intervalOriginalEveryMs = everyMs
      intervalOriginalCount = intervalCount
      intervalOriginalUnit = unit
      intervalAnchorOriginalMs = anchorAt
      intervalAnchorOriginalDate = anchorDate
    case let .cron(expression, timezone):
      self.timezone = timezone
      cronExpression = expression
      if let preset = Self.detectCronPreset(expression) {
        triggerKind = preset.kind
        minute = preset.minute
        hour = preset.hour
        weeklyWeekday = preset.weekday
        monthlyDay = preset.day
      } else {
        triggerKind = .cron
      }
    }
  }

  private mutating func applyPlacement(_ placement: SchedulePlacement) {
    switch placement {
    case .auto:
      placementMode = .auto
      machineIds = []
    case let .prefer(ids):
      placementMode = .prefer
      machineIds = Self.orderedMachineIds(ids)
    case let .fixed(ids):
      placementMode = .fixed
      machineIds = Self.orderedMachineIds(ids)
    }
  }

  // A malformed host fixture must not produce duplicate rows or split counts;
  // keep the first occurrence so the listed priority survives deduplication.
  private static func orderedMachineIds(_ ids: [String]) -> [String] {
    var seen = Set<String>()
    return ids.filter { seen.insert($0).inserted }
  }

  // Selecting appends after the current list, so removing and reselecting a
  // machine lowers its priority instead of restoring an earlier position.
  mutating func toggleMachine(_ machineId: String) {
    if let index = machineIds.firstIndex(of: machineId) {
      machineIds.remove(at: index)
    } else {
      machineIds.append(machineId)
    }
  }

  // MARK: - Trigger

  var triggerDescription: String? {
    guard case let .success(trigger) = validatedTrigger() else { return nil }
    return FleetPresentation.trigger(trigger)
  }

  func validatedTrigger(now: Date = Date()) -> Result<ScheduleTrigger, FleetEditorError> {
    switch triggerKind {
    case .once:
      let at = Self.milliseconds(onceAt)
      // A paused plan can pass its scheduled time while its title is being edited.
      guard at == originalOnceAt || at > Self.milliseconds(now) else {
        return .failure(.invalid([.init(field: "trigger", message: FleetCopy.onceMustBeFuture)]))
      }
      return .success(.once(at: at))
    case .interval:
      let everyMs: Int64
      if let original = intervalOriginalEveryMs,
         intervalCount == intervalOriginalCount,
         intervalUnit == intervalOriginalUnit {
        everyMs = original
      } else {
        guard intervalCount >= 1, intervalCount <= 1_000_000_000 else {
          return .failure(.invalid([.init(field: "trigger", message: "间隔数量需为 1 到 10 亿之间的整数。")]))
        }
        everyMs = Int64(intervalCount) * intervalUnit.milliseconds
      }
      guard everyMs >= FleetLimits.minIntervalMs else {
        return .failure(.invalid([.init(field: "trigger", message: "间隔不能短于 1 秒。")]))
      }
      let anchorAt: Int64
      if let originalAnchor = intervalAnchorOriginalMs,
         let originalDate = intervalAnchorOriginalDate,
         intervalAnchor == originalDate || Self.sameDisplayedMinute(intervalAnchor, originalDate) {
        anchorAt = originalAnchor
      } else {
        anchorAt = Self.milliseconds(intervalAnchor)
      }
      return .success(.interval(everyMs: everyMs, anchorAt: anchorAt))
    case .daily, .weekly, .monthly:
      var issues: [FleetEditorIssue] = []
      if !(0...23).contains(hour) || !(0...59).contains(minute) {
        issues.append(.init(field: "trigger", message: "请选择有效的时刻。"))
      }
      if triggerKind == .weekly && !(1...7).contains(weeklyWeekday) {
        issues.append(.init(field: "trigger", message: "请选择有效的星期。"))
      }
      if triggerKind == .monthly && !(1...31).contains(monthlyDay) {
        issues.append(.init(field: "trigger", message: "每月日期需为 1 到 31。"))
      }
      guard issues.isEmpty else { return .failure(.invalid(issues)) }
      let expression: String
      switch triggerKind {
      case .daily: expression = Self.dailyCron(hour: hour, minute: minute)
      case .weekly: expression = Self.weeklyCron(hour: hour, minute: minute, calendarWeekday: weeklyWeekday)
      default: expression = Self.monthlyCron(hour: hour, minute: minute, day: monthlyDay)
      }
      return cronResult(expression: expression)
    case .cron:
      return cronResult(expression: cronExpression)
    }
  }

  private func cronResult(expression: String) -> Result<ScheduleTrigger, FleetEditorError> {
    var issues: [FleetEditorIssue] = []
    let validation = G0Transport.validateFleetCron(expression, maxLength: FleetLimits.maxCron)
    let normalized: String
    switch validation {
    case let .valid(value):
      normalized = value
    case let .invalid(issue):
      issues.append(.init(field: "trigger", message: Self.cronIssueMessage(issue)))
      normalized = expression.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let message = Self.timezoneIssue(timezone) {
      issues.append(.init(field: "timezone", message: message))
    }
    guard issues.isEmpty else { return .failure(.invalid(issues)) }
    return .success(.cron(expression: normalized, timezone: timezone))
  }

  static func dailyCron(hour: Int, minute: Int) -> String { "\(minute) \(hour) * * *" }

  static func weeklyCron(hour: Int, minute: Int, calendarWeekday: Int) -> String {
    "\(minute) \(hour) * * \(max(0, min(6, calendarWeekday - 1)))"
  }

  static func monthlyCron(hour: Int, minute: Int, day: Int) -> String {
    "\(minute) \(hour) \(day) * *"
  }

  // Cron presets the phone can edit in its own controls. A 6-field expression or
  // any step/range/list falls back to the raw cron editor.
  static func detectCronPreset(_ expression: String) -> (kind: FleetTriggerKind, minute: Int, hour: Int, weekday: Int, day: Int)? {
    let parts = expression.trimmingCharacters(in: .whitespacesAndNewlines).split(whereSeparator: \.isWhitespace).map(String.init)
    guard parts.count == 5, let minute = plainInt(parts[0], 0...59), let hour = plainInt(parts[1], 0...23) else {
      return nil
    }
    let dayOfMonth = parts[2]
    let month = parts[3]
    let dayOfWeek = parts[4]
    guard month == "*" else { return nil }
    if dayOfMonth == "*" && dayOfWeek == "*" {
      return (.daily, minute, hour, 1, 1)
    }
    if dayOfMonth == "*", let cronWeekday = plainInt(dayOfWeek, 0...7) {
      // Cron 0 or 7 is Sunday; Calendar weekday 1 is Sunday.
      let calendarWeekday = cronWeekday == 7 ? 1 : cronWeekday + 1
      return (.weekly, minute, hour, calendarWeekday, 1)
    }
    if dayOfWeek == "*", let day = plainInt(dayOfMonth, 1...31) {
      return (.monthly, minute, hour, 1, day)
    }
    return nil
  }

  private static func plainInt(_ value: String, _ range: ClosedRange<Int>) -> Int? {
    guard !value.isEmpty, value.allSatisfy(\.isNumber), let number = Int(value), range.contains(number) else {
      return nil
    }
    return number
  }

  static func cronIssue(expression: String) -> String? {
    guard case let .invalid(issue) = G0Transport.validateFleetCron(expression, maxLength: FleetLimits.maxCron) else {
      return nil
    }
    return cronIssueMessage(issue)
  }

  private static func cronIssueMessage(_ issue: FleetCronIssue) -> String {
    switch issue {
    case .empty, .tooLong:
      return "Cron 表达式需为 1 到 \(FleetLimits.maxCron) 个字符。"
    case .fieldCount:
      return "Cron 表达式需要 5 段。"
    default:
      return "Cron 表达式格式无效，请检查范围、步长和月份/星期名称。"
    }
  }

  static func isValidTimezoneCharacters(_ timezone: String) -> Bool {
    !timezone.isEmpty && timezone.count <= FleetLimits.maxTimezone
      && timezone.unicodeScalars.allSatisfy { scalar in
        let value = scalar.value
        return (value >= 48 && value <= 57) || (value >= 65 && value <= 90) || (value >= 97 && value <= 122)
          || value == 95 || value == 43 || value == 45 || value == 47
      }
  }

  static func timezoneIssue(_ timezone: String) -> String? {
    guard isValidTimezoneCharacters(timezone), TimeZone(identifier: timezone) != nil else {
      return "请选择有效的时区名称。"
    }
    return nil
  }

  static func milliseconds(_ date: Date) -> Int64 {
    Int64((date.timeIntervalSince1970 * 1000).rounded())
  }

  private static func sameDisplayedMinute(_ left: Date, _ right: Date) -> Bool {
    let components: Set<Calendar.Component> = [.year, .month, .day, .hour, .minute]
    let calendar = Calendar.current
    return calendar.dateComponents(components, from: left) == calendar.dateComponents(components, from: right)
  }

  // MARK: - Validation

  func issues() -> [FleetEditorIssue] { issues(for: validatedTrigger()) }

  private func issues(for trigger: Result<ScheduleTrigger, FleetEditorError>) -> [FleetEditorIssue] {
    var issues: [FleetEditorIssue] = []
    let nameTrimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
    if nameTrimmed.isEmpty || nameTrimmed.count > FleetLimits.maxName || nameTrimmed.contains("\0") {
      issues.append(.init(field: "name", message: "名称不能为空，且不超过 \(FleetLimits.maxName) 个字符。"))
    }
    if prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || prompt.contains("\0")
      || prompt.utf8.count > FleetLimits.maxPromptBytes {
      issues.append(.init(field: "prompt", message: "提示词不能为空，且不超过 \(FleetLimits.maxPromptBytes / 1024) KiB。"))
    }

    if case let .failure(.invalid(triggerIssues)) = trigger {
      issues.append(contentsOf: triggerIssues)
    }

    let branchTrimmed = branch.trimmingCharacters(in: .whitespacesAndNewlines)
    if branchTrimmed.count > FleetLimits.maxBranch || branchTrimmed.contains("\0") {
      issues.append(.init(field: "branch", message: "分支不超过 \(FleetLimits.maxBranch) 个字符。"))
    }
    let mapped = cleanedPaths()
    if workspaceKind == .gitRepo {
      let repoTrimmed = repository.trimmingCharacters(in: .whitespacesAndNewlines)
      if repoTrimmed.isEmpty || repoTrimmed.count > FleetLimits.maxRepository || repoTrimmed.contains("\0") {
        issues.append(.init(field: "workspace", message: "请填写 Git 仓库（如 github.com/acme/scry）。"))
      }
    } else if mapped.isEmpty {
      issues.append(.init(field: "paths", message: FleetCopy.providePathsHint))
    }
    if mapped.count > FleetLimits.maxPathMappings {
      issues.append(.init(field: "paths", message: "最多为 \(FleetLimits.maxPathMappings) 台机器填写路径。"))
    }
    for (machineId, path) in mapped {
      if machineId.isEmpty || machineId.count > 128 || path.count > FleetLimits.maxPath || path.contains("\0") {
        issues.append(.init(field: "paths", message: "机器 \(machineId) 的路径无效。"))
        break
      }
    }

    if placementMode != .auto {
      if machineIds.isEmpty || machineIds.count > FleetLimits.maxMachineIds
        || machineIds.contains(where: { $0.isEmpty || $0.count > 128 }) {
        issues.append(.init(field: "placement", message: "选择 1 到 \(FleetLimits.maxMachineIds) 台机器。"))
      }
    }

    if !FleetLimits.providerIds.contains(preferredProvider) {
      issues.append(.init(field: "models", message: "首选 Provider 不在主机支持的列表中。"))
    }
    if let issue = Self.modelIssue(provider: preferredProvider, model: preferredModel, effort: preferredEffort,
                                   field: "models", label: "首选模型") {
      issues.append(issue)
    }
    if fallbacks.count > FleetLimits.maxModelFallbacks {
      issues.append(.init(field: "models", message: "最多添加 \(FleetLimits.maxModelFallbacks) 个备用模型。"))
    }
    for (index, fallback) in fallbacks.enumerated() {
      if let issue = Self.modelIssue(provider: fallback.provider, model: fallback.model, effort: fallback.effort,
                                     field: "models", label: "备用模型 \(index + 1)") {
        issues.append(issue)
      }
    }

    if notificationPolicy == .never && !notificationChannels.isEmpty {
      issues.append(.init(field: "notification", message: FleetCopy.notificationNeverFooter))
    }
    if notificationPolicy != .never && notificationChannels.isEmpty {
      issues.append(.init(field: "notification", message: FleetCopy.notificationChannelsFooter))
    }

    if dependsOn.count > FleetLimits.maxDependencies {
      issues.append(.init(field: "dependsOn", message: "最多依赖 \(FleetLimits.maxDependencies) 个定时任务。"))
    }
    if let scheduleId, dependsOn.contains(scheduleId) {
      issues.append(.init(field: "dependsOn", message: "定时任务不能依赖自身。"))
    }
    if dependsOn.contains(where: { $0.isEmpty || $0.count > 128 }) {
      issues.append(.init(field: "dependsOn", message: "依赖的任务 ID 无效。"))
    }
    return issues
  }

  private static func modelIssue(provider: String, model: String, effort: String, field: String,
                                 label: String) -> FleetEditorIssue? {
    let modelTrimmed = model.trimmingCharacters(in: .whitespacesAndNewlines)
    let effortTrimmed = effort.trimmingCharacters(in: .whitespacesAndNewlines)
    if !FleetLimits.providerIds.contains(provider) {
      return .init(field: field, message: "\(label) 的 Provider 不在主机支持的列表中。")
    }
    if modelTrimmed.isEmpty || modelTrimmed.count > 200 || modelTrimmed.contains("\0") {
      return .init(field: field, message: "\(label) 需要填写模型 ID（最多 200 个字符）。")
    }
    if effortTrimmed.count > 64 || effortTrimmed.contains("\0") {
      return .init(field: field, message: "\(label) 的推理强度最多 64 个字符。")
    }
    return nil
  }

  private func cleanedPaths() -> [String: String] {
    var result: [String: String] = [:]
    for (machineId, path) in paths {
      let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty { result[machineId] = trimmed }
    }
    return result
  }

  // MARK: - Draft / patch

  func validatedDraft(now: Date = Date()) -> Result<ScheduleDraft, FleetEditorError> {
    let validated = validatedTrigger(now: now)
    let issues = issues(for: validated)
    guard issues.isEmpty, case let .success(trigger) = validated else {
      return .failure(.invalid(issues))
    }
    let mapped = cleanedPaths()
    let workspace: ScheduleWorkspace
    if workspaceKind == .gitRepo {
      let branchValue = branch.trimmingCharacters(in: .whitespacesAndNewlines)
      workspace = .gitRepo(repository: repository.trimmingCharacters(in: .whitespacesAndNewlines),
                           branch: branchValue.isEmpty ? nil : branchValue,
                           paths: mapped.isEmpty ? nil : mapped)
    } else {
      let branchValue = branch.trimmingCharacters(in: .whitespacesAndNewlines)
      workspace = .machinePaths(paths: mapped, branch: branchValue.isEmpty ? nil : branchValue)
    }
    let placement: SchedulePlacement
    switch placementMode {
    case .auto: placement = .auto
    case .prefer: placement = .prefer(machineIds: machineIds)
    // Fixed only uses membership; keep its wire order independent of prefer priority.
    case .fixed: placement = .fixed(machineIds: machineIds.sorted())
    }
    let preferred = FleetModelChoice(provider: preferredProvider,
                                     model: preferredModel.trimmingCharacters(in: .whitespacesAndNewlines),
                                     effort: optionalTrim(preferredEffort))
    let fallbackChoices = fallbacks.map {
      FleetModelChoice(provider: $0.provider,
                       model: $0.model.trimmingCharacters(in: .whitespacesAndNewlines),
                       effort: optionalTrim($0.effort))
    }
    let channels: [FleetNotificationChannel]
    if notificationPolicy == .never {
      channels = []
    } else {
      channels = FleetNotificationChannel.allCases.filter { notificationChannels.contains($0) }
    }
    return .success(ScheduleDraft(
      name: name.trimmingCharacters(in: .whitespacesAndNewlines),
      prompt: prompt,
      trigger: trigger,
      workspace: workspace,
      placement: placement,
      strict: strict,
      models: FleetModelPlan(preferred: preferred, fallbacks: fallbackChoices),
      notification: ScheduleNotification(policy: notificationPolicy, channels: channels),
      overlap: overlap,
      dependsOn: dependsOn.sorted()
    ))
  }

  func validatedPatch() -> Result<SchedulePatch, FleetEditorError> {
    validatedDraft().map { .draft($0) }
  }

  var uniqueKey: String {
    if let scheduleId { return "edit:\(scheduleId)" }
    return "create"
  }

  private func optionalTrim(_ value: String) -> String? {
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }
}
