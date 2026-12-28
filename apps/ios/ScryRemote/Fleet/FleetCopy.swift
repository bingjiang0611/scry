import Foundation

enum FleetTransportError: Error, Equatable, Sendable {
  case notPaired
  case host(code: String)
  case invalidReply
  case transport(String)
}

// A read or write failure the UI can show without inventing a result. Host
// errors arrive as codes; transport loss leaves the outcome unconfirmed.
struct FleetFailure: Equatable, Sendable {
  enum Kind: Equatable, Sendable {
    case unpaired
    case offline
    case unsupported(String)
    case host(code: String)
    case invalidReply
    case busy
    case cancelled
  }

  let kind: Kind
  var detail: String? = nil

  static func classify(_ error: Error) -> FleetFailure {
    if let transport = error as? FleetTransportError {
      switch transport {
      case .notPaired: return FleetFailure(kind: .unpaired)
      case let .transport(detail): return FleetFailure(kind: .offline, detail: detail)
      case .invalidReply: return FleetFailure(kind: .invalidReply)
      case let .host(code):
        if code == "unknown_op" || code == "fleet_unsupported" {
          return FleetFailure(kind: .unsupported(code))
        }
        return FleetFailure(kind: .host(code: code))
      }
    }
    if error is FleetDecodeError { return FleetFailure(kind: .invalidReply) }
    if error is FormatError { return FleetFailure(kind: .host(code: "invalid_request"), detail: String(describing: error)) }
    if error is CancellationError { return FleetFailure(kind: .cancelled) }
    return FleetFailure(kind: .offline, detail: String(reflecting: error))
  }

  var message: String { FleetCopy.failure(self) }

  var isUnsupported: Bool {
    if case .unsupported = kind { return true }
    if case let .host(code) = kind {
      return ["protocol_upgrade_host", "protocol_upgrade_client", "protocol_mismatch"].contains(code)
    }
    return false
  }

  var isAuthorization: Bool {
    if case let .host(code) = kind {
      return ["device_not_authorized", "grant_expired", "grant_revoked", "unauthorized"].contains(code)
    }
    return false
  }

  var allowsRetry: Bool {
    switch kind {
    case .offline, .invalidReply: return true
    case .host(let code): return !isAuthorization && code != "invalid_request" && code != "model_permission_unsupported"
    case .unsupported, .unpaired, .busy, .cancelled: return false
    }
  }

  var code: String? {
    if case let .host(code) = kind { return code }
    if case let .unsupported(code) = kind { return code }
    return nil
  }

  // A write whose reply was lost or unreadable may already have been applied by
  // the host. Only a definite host answer or a pre-send rejection is safe to
  // report as failed.
  var isIndeterminateForWrite: Bool {
    switch kind {
    case .offline, .invalidReply, .cancelled: return true
    case .host(code: "outcome_unknown"): return true
    default: return false
    }
  }
}

enum FleetCopy {
  static let schedulesTitle = "定时任务"
  static let schedulesSubtitle = "按计划在机器上运行任务"
  static let notificationsTitle = "通知中心"
  static let notificationsSubtitle = "定时任务与 Agent 的通知"
  static let schedulesEntry = "定时任务"
  static let notificationsEntry = "通知中心"
  static let newSchedule = "新建定时任务"
  static let editSchedule = "编辑定时任务"
  static let save = "保存"
  static let create = "创建"
  static let cancel = "取消"
  static let delete = "删除"
  static let edit = "编辑"
  static let runNow = "立即运行"
  static let pause = "暂停"
  static let resume = "恢复"
  static let retry = "重试"
  static let releaseUnknown = "解除（不重发）"
  static let releaseUnknownTitle = "解除这次未确认操作？"
  static let releaseUnknownBody = "只解除本机对这次操作的等待，不会重发请求。主机可能已生效，也可能未生效；解除后请刷新列表核对主机上的实际状态。"
  static let releaseUnknownConfirm = "解除，不重发"
  static let refresh = "刷新"
  static let readAgain = "重新读取"
  static let ok = "知道了"
  static let dismiss = "关闭提示"
  static let history = "运行历史"
  static let readAgainHistory = "重新读取历史"
  static let loadMore = "加载更多"
  static let loadEarlier = "读取更早"
  static let resultSession = "结果会话"
  static let stopRun = "停止"
  static let stopRunTitle = "停止这次运行？"
  static let stopRunBody = "主机会请求停止这次运行。请在运行历史中确认结果。"
  static let deleteScheduleTitle = "删除定时任务？"
  static let deleteScheduleBody = "删除后不再安排新运行。已启动的任务会继续运行，如需停止请先在运行历史中操作。"
  static let deleteConfirm = "删除计划"
  static let stopRequested = "已请求停止，尚未确认"
  static let markLoadedRead = "将已加载的通知标为已读"
  static let markRead = "标为已读"
  static let unreadBadge = "未读"
  static let filterAll = "全部"
  static let filterUnread = "未读"
  static let unreadOnlyEmpty = "没有未读通知"
  static let notificationsEmpty = "还没有通知"
  static let notificationsEmptyDetail = "定时任务与 Agent 的通知会显示在这里。"
  static let schedulesEmpty = "还没有定时任务"
  static let schedulesEmptyDetail = "新建一项定时任务，让 Mac 按计划在机器上运行。"
  static let historyEmpty = "还没有运行记录"
  static let historyEmptyDetail = "主机尚未为这项计划记录运行。"
  static let readingSchedules = "正在读取定时任务…"
  static let readingHistory = "正在读取运行历史…"
  static let readingNotifications = "正在读取通知…"
  static let readingSession = "正在读取结果会话…"
  static let readingMachines = "正在读取主机机器列表…"
  static let readingProviders = "正在读取主机 Provider…"
  static let sessionEmpty = "这个会话还没有可读取的内容"
  static let sessionEmptyDetail = "主机返回的会话为空，可能尚未开始或已被清理。"
  static let sessionTruncated = "主机只返回了这一项的开头部分，其余内容未在本页显示。"
  static let sessionNoKey = "这次运行没有返回结果会话。"
  static let noMachines = "主机没有返回可用机器"
  static let noMachinesDetail = "主机尚未登记任何机器，或机器列表为空。"
  static let noProviders = "主机还未返回可用模型"
  static let noProvidersDetail = "可直接填写 Provider 与模型 ID；主机在创建与运行时会再次校验。"
  static let offlineTitle = "未连接到主机"
  static let offlineDetail = "请确认 Mac 在线、Scry 正在运行，然后重试。"
  static let unpairedTitle = "这台 iPhone 尚未配对"
  static let unpairedDetail = "先在 Mac 的 Scry 中配对，再管理定时任务与通知。"
  static let unsupportedTitle = "这台 Mac 暂不支持定时任务与通知"
  static let unsupportedDetail = "请更新并完全重启 Mac 端的 Scry，再回到这里重试。"
  static let refreshFailed = "这次刷新失败，仍显示上次读取的结果。"
  static let writeBusy = "上一次操作结果尚未确认，请先重试或解除未确认操作后再操作。"
  static let scheduleWriteConfirmed = "Mac 已确认原操作，请以刷新后的任务列表为准。"
  static let scheduleRefreshFailed = "Mac 已确认原操作，但未能刷新任务列表。请下拉刷新。"
  static let scheduleDeleted = "已删除定时任务"
  static let scheduleNotDeleted = "主机未删除该定时任务"
  static func confirmedSchedule(_ plan: FleetSchedule, patch: SchedulePatch?) -> String {
    if plan.state == .completed {
      return "「\(plan.name)」已结束，不会再自动运行。请在运行历史中查看执行情况。"
    }
    guard let patch else { return "已创建「\(plan.name)」" }
    if !patch.isStateOnly { return "已保存「\(plan.name)」" }
    return plan.state == .paused ? "已暂停「\(plan.name)」" : "已恢复「\(plan.name)」"
  }
  static let writeUnknown = "未确认这次操作是否已在 Mac 上生效。不会自动重发。"
  static let writeUnknownDetail = "可以重试同一请求（会沿用同一个请求 ID，主机据此去重）；或先刷新列表核对主机实际状态，再解除等待（不重发）。"
  static let writeReleasedTitle = "已解除未确认操作"
  static let writeReleasedDetail = "没有重发请求。主机上的实际状态仍未知，请刷新列表核对。"
  static let hostRejected = "主机没有应用这次操作"
  static let invalidReply = "主机返回了无法识别的数据，未应用任何更改。"
  static let cancelled = "已取消"
  static let dismissUnknownNotice = "提示已关闭。请刷新列表核对主机上的实际状态。"
  static let pendingLabel = "正在确认操作…"
  static let unknownLabel = "结果未知"
  static let actionFailedTitle = "操作未完成"
  static let noticeTitle = "已完成"
  static let provenance = "内容来自已配对的 Mac 主机"
  static let showPaths = "路径映射"
  static let providePathsHint = "至少为 1 台机器填写路径；空白表示不映射。"
  static let editRevisionConflict = "任务已被修改，请刷新后重试。"
  static let probePlacement = "预检执行主机"
  static let probingPlacement = "正在预检执行主机…"
  static let placementProbeTitle = "执行主机预检"
  static let strictFooter = "主机只在目标机器明确可用时运行；机器不可用或状态不明时跳过，不换机器重跑。"
  static let overlapFooter = "重叠时跳过本次，或最多排队一次，避免同一计划并发重复运行。"
  static let notificationNeverFooter = "从不通知时不发送到任何渠道。"
  static let notificationChannelsFooter = "至少选择一个渠道。"
  static let fallbackEmpty = "没有备用模型"
  static let addFallback = "添加备用模型"
  static let removeFallback = "移除备用模型"
  static let timezone = "时区"
  static let chooseTimezone = "选择时区"
  static let timezoneSearch = "搜索时区，如 Asia/Shanghai"
  static let timezoneCurrent = "使用设备当前时区"
  static let fromHostModels = "从主机模型选择"
  static let modelId = "模型 ID"
  static let effortOptional = "推理强度（可选）"
  static let provider = "Provider"
  static let scheduleName = "名称"
  static let prompt = "提示词"
  static let triggerSection = "时间规则"
  static let workspaceSection = "工作区"
  static let placementSection = "机器与防重复"
  static let modelsSection = "模型与备用"
  static let notificationSection = "通知"
  static let dependencySection = "依赖串联"
  static let basicsSection = "基本信息"
  static let repository = "Git 仓库"
  static let repositoryHint = "如 github.com/acme/scry"
  static let branch = "分支（可选）"
  static let branchNone = "任意分支"
  static let pathsSectionTitle = "机器路径"
  static let dependenciesEmpty = "没有其他定时任务可依赖"
  static let dependenciesUnavailable = "读取任务列表后才能选择依赖。"
  static let schemaUnavailable = "主机返回的结构不受支持"
  static let noNotificationDetail = "没有更多内容。"
  static let runDetails = "详情"

  static let triggerPickerLabel = "重复方式"
  static let onceLabel = "运行时间"
  static let onceMustBeFuture = "请选择晚于当前时间的运行时间。"
  static let intervalLabel = "间隔"
  static let intervalAnchorLabel = "首次基准时间"
  static let timeLabel = "时间"
  static let weekdayLabel = "星期"
  static let monthlyDayLabel = "每月日期"
  static let cronLabel = "Cron 表达式"
  static let cronHint = "5 段（分 时 日 月 周）；支持数字、* / , -、范围与步长；月份/星期可用 JAN、MON 等三字母英文。"
  static let cronPreviewLabel = "将按以下时间运行"
  static let workspaceTypeLabel = "工作区类型"
  static let pathsRequiredTitle = "机器路径"
  static let pathsOptionalTitle = "为部分机器覆盖路径（可选）"
  static let addPath = "添加机器路径"
  static let chooseMachine = "选择机器"
  static let allMachinesAdded = "所有机器都已添加路径。"
  static let removePath = "移除路径"
  static let removeDependency = "移除依赖"
  static let pathPlaceholder = "路径，如 /Users/me/project"
  static let branchPlaceholder = "任意分支"
  static let placementModeLabel = "机器选择"
  static let placementAutoFooter = "自动：主机每次选择可用机器。"
  static let placementPreferFooter = "优先：按列表顺序优先选择这些机器。"
  static let placementFixedFooter = "固定：只在这些机器上运行；不可用时由主机拒绝或跳过。"
  static let targetMachines = "目标机器"
  static let strictLabel = "严格防重复"
  static let overlapLabel = "重叠运行"
  static let preferredModelTitle = "首选模型"
  static let fallbacksTitle = "备用模型"
  static let chooseModelFromHost = "从主机模型选择"
  static let modelTitle = "模型"
  static let effortLabel = "推理强度（可选）"
  static let notificationPolicyLabel = "何时通知"
  static let notificationChannelsLabel = "通知渠道"
  static let dependsOnLabel = "依赖的定时任务"
  static let dependsOnFooter = "选择本任务依赖的其他定时任务；主机在调度时校验并串联。"
  static let dependsOnEmpty = "不依赖其他定时任务"
  static let issueTitle = "请先修正以下问题"
  static let editorFooter = "保存前会校验填写内容；主机保存成功后才会显示为已生效。"
  static let saving = "正在提交…"
  static let probeSelected = "主机将选择"
  static let probeRejected = "未选原因"
  static let probeNoSelection = "主机当前没有选出机器。"
  static let probeUnavailable = "主机没有返回预检结果。"
  static let provenanceHost = "内容来自已配对的 Mac 主机"
  static func runsCount(_ count: Int) -> String { "共 \(count) 次运行" }
  static func unreadSummary(_ count: Int) -> String { "\(count) 条未读" }
  static let unreadUnavailable = "未读数暂不可用，请刷新"
  static func emptyFilteredSchedules(_ filter: String) -> String { "没有\(filter)的定时任务" }
  static let noSession = "这次运行没有返回结果会话。"
  static let resultSessionOpen = "查看结果会话"
  static let stoppedAt = "停止于"
  static let startedAt = "开始"
  static let endedAt = "结束"
  static let notRecorded = "未记录"
  static let statusLabel = "状态"
  static let sessionPending = "结果会话尚未生成"
  static let scheduledFor = "计划时间"
  static let machineSource = "执行主机"
  static let dependencyNote = "依赖运行"
  static let queuedFromNote = "排队自运行"
  static let errorLabel = "错误"
  static let stopReasonLabel = "停止原因"
  static let skipEmptyNoMachines = "没有目标机器"
  static let chooseMachinesHint = "至少选择 1 台机器。"
  static let modelPickerTitle = "主机模型"
  static let modelPickerMachine = "读取哪台机器"
  static let modelPickerRead = "读取模型"
  static let modelPickerUse = "使用"
  static let modelPickerEmptyModels = "这台主机未返回可用模型，可手动填写模型 ID。"
  static let timezoneCurrentHint = "当前设备时区"
  static let timezoneNoMatch = "没有匹配的时区"
  static let promptPlaceholder = "描述这项任务要做什么…"
  static let modelIdPlaceholder = "模型 ID"
  static let effortPlaceholder = "推理强度，如 high（可留空）"
  static let probeCandidates = "候选机器"
  static let dependenciesTruncated = "只列出主机返回的前 100 个定时任务。"

  static func promptBytes(_ count: Int, _ max: Int) -> String { "\(count) / \(max) 字节" }
  static func monthlyDayOption(_ day: Int) -> String { "\(day) 日" }
  static func fallbackLabel(_ index: Int) -> String { "备用模型 \(index + 1)" }

  static func failure(_ failure: FleetFailure) -> String {
    switch failure.kind {
    case .unpaired: return unpairedTitle
    case .offline: return offlineTitle + "。" + offlineDetail
    case .unsupported: return unsupportedTitle + "。" + unsupportedDetail
    case .invalidReply: return invalidReply
    case .busy: return writeBusy
    case .cancelled: return cancelled
    case let .host(code): return hostError(code)
    }
  }

  static func hostError(_ code: String) -> String {
    switch code {
    case "outcome_unknown":
      return writeUnknown
    case "issuer_not_authorized":
      return "请在发起或执行这次运行的 Mac 上操作。"
    case "unknown_op", "fleet_unsupported":
      return unsupportedTitle + "。" + unsupportedDetail
    case "protocol_upgrade_host":
      return "请更新并完全重启 Mac 端的 Scry。"
    case "protocol_upgrade_client", "protocol_mismatch":
      return "请更新 iPhone 上的 Scry，再连接这台 Mac。"
    case "device_not_authorized", "grant_expired", "grant_revoked", "unauthorized":
      return "访问授权已失效，请重新配对。"
    case "invalid_request":
      return "主机拒绝了请求（invalid_request），请检查填写内容。"
    case "model_permission_unsupported":
      return "这项计划的权限不支持所选模型。请更换首选模型或备用模型。"
    case "schedule_revision_conflict", "revision_conflict", "conflict":
      return editRevisionConflict
    case "schedule_not_found", "not_found":
      return "定时任务不存在，可能已被删除，请刷新列表。"
    case "machine_unavailable", "machine_not_found", "unpaired", "fleet_unknown_peer":
      return "所选机器不可用或不存在，请刷新机器列表。"
    case "quorum_unmet":
      return "没有机器同时满足严格防重复要求。"
    case "session_not_found":
      return "主机上没有找到这个结果会话，可能已被清理。"
    case "fleet_unavailable":
      return "主机当前无法提供定时任务服务（fleet_unavailable），请稍后重试。"
    default:
      return "主机拒绝了操作（\(code)）。"
    }
  }

  static func unreadCount(_ count: Int) -> String { count > 99 ? "99+" : "\(count)" }

  static func dependencyMissing(_ id: String) -> String { "任务 \(id)（不在已加载列表中）" }

  static func notificationSchedule(_ name: String?) -> String {
    name.map { "来自计划「\($0)」" } ?? "来自定时任务"
  }
}

enum FleetPresentation {
  static func date(_ ms: Int64?) -> String {
    guard let ms, ms > 0 else { return "—" }
    let date = Date(timeIntervalSince1970: Double(ms) / 1000)
    return date.formatted(date: .abbreviated, time: .shortened)
  }

  static func time(_ ms: Int64?) -> String {
    guard let ms, ms > 0 else { return "—" }
    let date = Date(timeIntervalSince1970: Double(ms) / 1000)
    return date.formatted(date: .omitted, time: .shortened)
  }

  static func state(_ state: ScheduleState) -> String {
    switch state {
    case .active: return "已启用"
    case .paused: return "已暂停"
    case .completed: return "已完成"
    }
  }

  static func trigger(_ trigger: ScheduleTrigger) -> String {
    switch trigger {
    case let .once(at):
      return "单次 · \(date(at))"
    case let .interval(everyMs, _):
      return "间隔 · \(interval(everyMs))"
    case let .cron(expression, timezone):
      return "Cron \(expression) · \(timezone)"
    }
  }

  static func interval(_ everyMs: Int64) -> String {
    let units: [(Int64, String)] = [(86_400_000, "天"), (3_600_000, "小时"), (60_000, "分钟"), (1_000, "秒")]
    for (size, label) in units where everyMs % size == 0 {
      return "每 \(everyMs / size) \(label)"
    }
    return "每 \(everyMs) 毫秒"
  }

  static func placement(_ placement: SchedulePlacement, strict: Bool,
                        machineName: (String) -> String) -> String {
    let base: String
    switch placement {
    case .auto:
      base = "自动选择可用机器"
    case let .prefer(ids):
      base = "优先 " + ids.map(machineName).joined(separator: "、")
    case let .fixed(ids):
      base = "固定 " + ids.map(machineName).joined(separator: "、")
    }
    return strict ? base + " · 严格防重复" : base
  }

  static func workspace(_ workspace: ScheduleWorkspace) -> String {
    switch workspace {
    case let .gitRepo(repository, branch, paths):
      var parts = ["Git \(repository)"]
      if let branch, !branch.isEmpty { parts.append("分支 \(branch)") }
      if let paths, !paths.isEmpty { parts.append("\(paths.count) 台机器路径") }
      return parts.joined(separator: " · ")
    case let .machinePaths(paths, branch):
      var parts = ["机器路径 \(paths.count) 台"]
      if let branch, !branch.isEmpty { parts.append("分支 \(branch)") }
      return parts.joined(separator: " · ")
    }
  }

  static func providerLabel(_ id: String) -> String {
    switch id {
    case "claude": return "Claude"
    case "codex": return "Codex"
    case "qoder": return "Qoder"
    case "opencode": return "OpenCode"
    case "pi": return "Pi"
    case "rotom": return "Rotom"
    case "antigravity": return "Antigravity"
    default: return id
    }
  }

  static func modelChoice(_ choice: FleetModelChoice) -> String {
    var text = "\(providerLabel(choice.provider)) · \(choice.model)"
    if let effort = choice.effort, !effort.isEmpty { text += " · \(effort)" }
    return text
  }

  static func models(_ plan: FleetModelPlan) -> String {
    var text = modelChoice(plan.preferred)
    if !plan.fallbacks.isEmpty {
      text += "（+\(plan.fallbacks.count) 个备用）"
    }
    return text
  }

  static func notification(_ notification: ScheduleNotification) -> String {
    let policy = notificationPolicy(notification.policy)
    guard !notification.channels.isEmpty else { return policy }
    return policy + " · " + notification.channels.map(channelLabel).joined(separator: "、")
  }

  static func notificationPolicy(_ policy: FleetNotificationPolicy) -> String {
    switch policy {
    case .always: return "总是通知"
    case .failure: return "仅失败时"
    case .agent: return "Agent 决定"
    case .never: return "从不通知"
    }
  }

  static func channelLabel(_ channel: FleetNotificationChannel) -> String {
    switch channel {
    case .desktop: return "桌面"
    case .iphone: return "iPhone"
    case .center: return "通知中心"
    }
  }

  static func overlap(_ policy: FleetOverlapPolicy) -> String {
    policy == .skip ? "重叠时跳过" : "重叠时排队一次"
  }

  static func runStatus(_ status: FleetRunStatus) -> String {
    switch status {
    case .pending: return "等待中"
    case .starting: return "启动中"
    case .running: return "运行中"
    case .succeeded: return "成功"
    case .failed: return "失败"
    case .stopped: return "已停止"
    case .skipped: return "已跳过"
    case .unknown: return "结果未知"
    }
  }

  static func runNotice(_ run: FleetScheduleRun, action: FleetRunAction,
                        scheduleName: String?) -> (title: String, detail: String?) {
    let name = scheduleName.map { "「\($0)」" } ?? "本次任务"
    if !run.status.isTerminal && (action == .stop || run.stopPending) {
      return ("\(name)\(FleetCopy.stopRequested)", "请刷新运行历史核对结果。")
    }
    switch run.status {
    case .pending: return ("\(name)等待运行", nil)
    case .starting: return ("\(name)正在启动", nil)
    case .running: return ("\(name)正在运行", nil)
    case .succeeded: return ("\(name)运行成功", nil)
    case .failed: return ("\(name)运行失败", "请在运行历史中查看失败原因。")
    case .stopped: return ("\(name)已停止", nil)
    case .skipped: return ("\(name)已跳过", "请在运行历史中查看详情。")
    case .unknown: return ("\(name)运行结果未知", "请先刷新运行历史，避免重复执行。")
    }
  }

  static func runTrigger(_ trigger: String) -> String {
    switch trigger {
    case "scheduled": return "计划"
    case "manual": return "手动"
    case "dependency": return "依赖"
    default: return trigger
    }
  }

  static func machineAvailability(_ availability: FleetMachineAvailability) -> String {
    switch availability {
    case .available: return "可用"
    case .busy: return "忙碌"
    case .offline: return "离线"
    case .unauthorized: return "未授权"
    case .unknown: return "状态未知"
    }
  }

  static func providerAvailability(_ availability: FleetMachineProviderAvailability) -> String {
    switch availability {
    case .ready: return "就绪"
    case .authRequired: return "需要登录"
    case .unavailable: return "不可用"
    case .unknown: return "状态未知"
    }
  }

  static func machineReason(_ reason: String?) -> String {
    switch reason {
    case "auto": return "自动"
    case "preferred": return "优先"
    case "fallback": return "备用"
    case "manual": return "手动"
    case .some(let other): return other
    case nil: return "未记录"
    }
  }

  static func machineRejection(_ reason: String) -> String {
    switch reason {
    case "unpaired": return "未配对"
    case "offline": return "离线"
    case "busy": return "忙碌"
    case "unauthorized": return "未授权"
    case "workspace_missing": return "缺少工作区"
    case "quorum_unmet": return "严格防重复未满足"
    default: return "未知（\(reason)）"
    }
  }

  static func machineName(_ id: String?, machines: [FleetMachineSummary]) -> String {
    guard let id, !id.isEmpty else { return "未指定" }
    if let machine = machines.first(where: { $0.id == id }) { return machine.name }
    return "\(id)（未在机器列表中）"
  }

  static func origin(_ origin: FleetOrigin) -> String {
    switch origin.kind {
    case "user":
      return origin.surface == "iphone" ? "iPhone" : "桌面"
    case "agent":
      return origin.sessionKey.map { "Agent · \($0)" } ?? "Agent"
    case "schedule":
      return origin.scheduleId.map { "定时任务 \($0)" } ?? "定时任务"
    default:
      return "来源未知"
    }
  }

  static func stopReason(_ reason: String?) -> String? {
    guard let reason else { return nil }
    switch reason {
    case "user": return "用户停止"
    case "schedule_paused": return "计划暂停"
    case "schedule_deleted": return "计划删除"
    case "timeout": return "超时"
    case "machine_unreachable": return "机器不可达"
    default: return reason
    }
  }

  static func sessionAuthor(_ author: String) -> String {
    switch author {
    case "user": return "用户"
    case "agent": return "Agent"
    case "system": return "系统"
    default: return "不可用"
    }
  }

  static func severity(_ severity: String) -> String {
    switch severity {
    case "success": return "成功"
    case "failure": return "失败"
    case "warning": return "警告"
    default: return "提示"
    }
  }

  static func notificationKind(_ kind: String) -> String {
    switch kind {
    case "schedule_run": return "定时任务运行"
    case "agent": return "Agent"
    default: return "系统"
    }
  }
}
