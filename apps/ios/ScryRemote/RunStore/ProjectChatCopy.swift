import Foundation
import RemoteTransport

enum ProjectChatCopy {
  static let main = "项目主对话"
  static let openConversation = "打开对话"
  static let reading = "正在读取项目主对话"
  static let compose = "描述项目目标，或询问任务进展…"
  static let empty = "在这里安排项目任务"
  static let emptyDetail = "发送目标后，可在这里跟进任务并打开每段对话。"
  static let noHistory = "这项任务还没有可读的对话记录。"
  static let partial = "目前只显示 Mac 已提供的记录。"
  static let archivedReply = "助手"
  static let taskFallback = "项目任务"
  static let moreTasks = "还有其他任务，请在 Mac 上查看。"
  static let cannotOpenTask = "当前无法打开此任务，请在 Mac 上查看。"
  static let chooseProvider = "请选择 Agent"
  static let noDelegation = "Claude 在 Scry 中不支持自动分派。需要分派任务时，请切换 Agent。"
  static let disabled = "主对话的会话间消息已关闭，暂时无法分派任务。"
  static let pendingElsewhere = "上一次发送尚未确认，可先浏览这段对话。"
  static let backToRun = "返回任务"
  static let desktopApproval = "请在 Mac 上处理这项审批。"
  static let awaitingQuestion = "任务正在等待回复。请刷新，或在 Mac 上处理。"
  static let approval = "等待审批"
  static let reply = "等待回复"
  static let refreshStatus = "刷新任务和对话"
  static let readOnly = "这项任务目前只可查看。"
  static let unavailableRun = "暂时无法跟进这次运行，请刷新。"
  static func taskCount(_ count: Int) -> String { "任务 \(count)" }
  static func subtitle(_ host: String, project: String) -> String { "\(host) · \(project)" }

  static func failure(_ failure: ProjectChatFailure) -> String {
    switch failure {
    case .unpaired: return "未连接到 Mac，请先配对。"
    case .disconnected: return "无法连接执行主机。请检查网络和 Mac 上的 Scry，然后重试。"
    case .unsupported: return "当前版本不支持项目主对话，请更新手机和 Mac 上的 Scry。"
    case .revoked: return "连接授权已失效，请重新配对。"
    case .unavailable: return "此项目或任务已不可用。请返回项目列表，确认所在主机和项目权限。"
    case .historyChanged: return "对话已更新，请刷新后再加载更早的内容。"
    case .invalidReply: return "未能核对主机返回的对话，请刷新后重试。"
    }
  }

  static func status(_ task: G0Transport.ProjectChatTask) -> String {
    switch task.blocker {
    case "message_approval": return "需在 Mac 审批"
    case "approval": return approval
    case "question": return reply
    default: break
    }
    switch task.status {
    case "pending": return "等待开始"
    case "waiting":
      if task.waitingFor == "background" { return "后台运行中" }
      return task.activeRunId == nil ? "等待进展" : "运行中"
    case "blocked": return "等待处理"
    case "completed": return "已完成"
    case "failed": return "执行失败"
    case "stopped": return "已停止"
    case "taken_over": return "已接管"
    case "revoked": return "授权已撤销"
    default: return "状态未知"
    }
  }

  static func taskDetail(_ task: G0Transport.ProjectChatTask) -> String {
    var details = [status(task)]
    if let provider = task.providerId { details.append(ConnectionCopy.providerLabel(provider)) }
    switch task.delivery {
    case "pending": details.append("结果待送达")
    case "delivered": details.append("已安排回送")
    case "confirmed": details.append("已确认接收")
    case "revoked": details.append("结果发送已撤销")
    default: break
    }
    return details.joined(separator: " · ")
  }
}
