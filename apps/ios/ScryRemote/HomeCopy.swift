import Foundation

extension ConnectionCopy {
  // Port of src/renderer/format.ts relTime. Static copy, not a ticking Date Text.
  static func relTime(_ milliseconds: Double, now: Double = Date().timeIntervalSince1970 * 1_000) -> String {
    let elapsed = now - milliseconds
    if elapsed < 3_600_000 { return "\(Int(max(1, (elapsed / 60_000).rounded())))m" }
    let hours = elapsed / 3_600_000
    if hours < 24 { return "\(Int(hours.rounded()))h" }
    let days = hours / 24
    if days < 7 { return "\(Int(days.rounded()))d" }
    if days < 30 { return "\(Int((days / 7).rounded()))w" }
    return "\(Int((days / 30).rounded()))mo"
  }

  static let tabActivity = "动态"
  static let openSidebar = "展开侧栏"
  static let closeSidebar = "收起侧栏"
  static let newSessionHint = "描述任务，Mac 上的 Agent 会在所选项目里执行"
  static let homeNeedsReply = "需要回复"
  static let sectionRunning = "进行中"
  static let sectionCompleted = "已完成"
  static let homeWaiting = "待回答"
  static let activityEmpty = "暂无需要处理的任务"
  static func noActivityMatches(_ query: String) -> String { "没有与「\(query)」匹配的任务" }
  static func noSessionMatches(_ query: String) -> String { "没有与「\(query)」匹配的会话" }
  static func activityOverflow(_ count: Int) -> String { "另有 \(count) 条，请搜索定位" }
  static let expanded = "已展开"
  static let collapsed = "已收起"
  static func projectDisclosure(_ name: String) -> String { "\(name) 的会话列表" }
  static func openProjectChat(_ name: String, host: String) -> String { "打开 \(host) 上 \(name) 的项目主对话" }
  static func activityProject(_ name: String, host: String) -> String { "\(name) 主对话 · \(host)" }
  static let sendMessage = "发送"
  static let hideKeyboard = "收起键盘"
  static let attachmentMenu = "附件"
  static let photoLibrary = "照片图库"
  static let readingPhotos = "正在读取照片"
  static let cancelReadingPhotos = "取消读取照片"
  static let photoReadCancelled = "已取消读取照片，原有文字和附件已保留。"
  static let photoReadTimedOut = "读取照片超时，草稿已保留。请检查网络后重新选取照片。"
  static let textOrCodeFile = "文本或代码文件"
  static let defaultApproval = "默认审批"
  static func permissionMenu(_ label: String) -> String { "权限 · \(label)" }
  static func switchPermission(_ label: String) -> String { "切为\(label)" }
  static let choosePermission = "选择权限"
  static func permissionLocked(_ label: String) -> String { "已由 Mac 锁定为\(label)" }
  static func attachmentAndPermission(_ label: String) -> String { "添加附件与权限，当前\(label)" }
  static func composerAgent(_ label: String) -> String { "Agent：\(label)" }
  static func lockedComposerAgent(_ label: String) -> String { "已锁定 Agent：\(label)" }
  static let attachmentCountLimit = "附件最多 4 项"
  static let attachmentNameLimit = "附件名称过长"
  static func attachmentSizeLimit(_ name: String) -> String { "\(name) 超过 512 KB；请压缩后重试" }
  static let attachmentTotalLimit = "附件总大小不能超过 700 KB"
  static let ignoredExtraImages = "附件最多 4 项，已忽略多余图片"
  static let unreadableImage = "无法读取所选图片"
  static func imageReadFailed(_ reason: String) -> String { "图片读取失败：\(reason)" }
  static let imageBudgetFailed = "无法把所选图片压缩到剩余附件额度内"
  static let ignoredExtraFiles = "附件最多 4 项，已忽略多余文件"
  static func sourceFileLimit(_ name: String) -> String { "\(name) 过大；图片原文件需小于 24 MB，文本需小于 512 KB" }
  static func fileImageBudgetFailed(_ name: String) -> String { "无法把 \(name) 压缩到剩余附件额度内" }
  static func nonUTF8File(_ name: String) -> String { "\(name) 不是可读取的 UTF-8 文本文件" }
  static func fileReadFailed(_ reason: String) -> String { "文件读取失败：\(reason)" }
}
