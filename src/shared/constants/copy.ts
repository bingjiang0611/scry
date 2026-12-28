import type { WorkspaceDiffResult } from '../trace'
import { PROVIDER_LABELS, type ProviderId } from '../provider.js'

type WorkspaceDiffState = WorkspaceDiffResult | null | undefined

function label(result: WorkspaceDiffState): string {
  if (result === undefined) return '尚未采集'
  if (result === null) return '采集中'
  switch (result.status) {
    case 'captured': return '无改动'
    case 'unavailable': return '不可用'
    case 'timeout': return '采集超时'
    case 'failed': return '采集失败'
  }
}

function detail(result: WorkspaceDiffState): string {
  if (!result) return label(result)
  if (result.status === 'captured') return result.files.length ? count(result.files.length) : label(result)
  const reasons: Record<Exclude<WorkspaceDiffResult, { status: 'captured' }>['reason'], string> = {
    not_git: '当前目录不是 Git 工作树',
    no_head: '仓库尚无 HEAD，无法比较改动',
    deadline: 'Git 采集超时',
    git_error: 'Git 采集失败',
    no_baseline: '缺少 Git 比较基线',
    baseline_after_write: 'Git 基线晚于写入开始，无法确认改动',
    request_failed: '无法读取工作区改动',
    workspace_limit: '工作区改动超出只读统计上限',
    workspace_attributes: 'Git 属性或换行转换不支持只读统计，无法准确统计',
    workspace_file_type: '未跟踪路径包含不支持的文件类型，无法准确统计',
    workspace_index: '工作区使用 assume-unchanged 或 skip-worktree，无法准确统计',
    workspace_submodule: '子模块改动不支持只读统计，无法准确统计'
  }
  return reasons[result.reason]
}

const count = (value: number): string => `${value} 个工作区文件的 Git 净改动`

const qoderAccountChanged = 'Qoder 登录身份与会话绑定不一致。请新建会话后发送；在当前会话重试不会解除绑定。'
const piRetryFailure = '继续当前会话重试；若再次中止，请检查上游 Provider 状态与 Rotom 日志'

export const piRuntimeCopy = {
  qoderAccountChanged,
  retryFailure: piRetryFailure,
  transportFailure: '检查上游服务和代理连接（WebSocket 与 SSE）；若修改了 shell 代理配置，请重启 Scry 后重试',
  qoderAccountChangedHint: (detail?: string): string => {
    if (!detail || detail === piRetryFailure) return qoderAccountChanged
    return detail.includes(qoderAccountChanged) ? detail : `${qoderAccountChanged} ${detail}`
  }
}

export const historyCopy = {
  nativeRecovery: (providerId: ProviderId): string =>
    `来自 ${PROVIDER_LABELS[providerId]} 原生会话记录。Scry 运行归档缺失，终态、审批、用量与文件变更未核对。`,
  nativeArchiveFallback: (detail: string): string => `已显示 Scry 归档；Pi 原生历史未能核对：${detail}`,
  nativeBodyFallback: (detail: string): string => `已显示 Scry 归档；Pi 原生正文未能核对：${detail}`,
  nativePageReload: 'Pi 原生历史在翻页期间发生变化，请重新打开会话',
  nativeSnapshotChanged: 'Pi 原生会话在读取期间发生变化，请重新打开会话',
  nativeEntryInvalid: 'Pi 原生会话 entry id 无效',
  nativeRecordLimit: 'Pi 原生会话记录数超过 1000000 条',
  incompleteArchive: '部分历史归档无法读取；当前内容可能不完整。'
}

export const workspaceDiffCopy = {
  invalidDirectory: '无效的工作目录',
  invalidScope: '无效的差异范围',
  invalidHistoryRequest: '无效的提交比较请求',
  historyBusy: '正在读取其他差异，请稍后重试',
  heading: 'Changes',
  overviewHeading: '工作区未提交改动（vs HEAD）',
  freshness: (result: WorkspaceDiffState, refreshing: boolean): string => {
    const source = result?.collectedAt ? `来源 ${new Date(result.collectedAt).toLocaleTimeString()}` : ''
    return refreshing ? (source ? `刷新中 · ${source}` : '刷新中') : source
  },
  binary: 'binary',
  scope: '当前工作树对比 HEAD（含未跟踪新文件，不含 ignored）· 含本会话之外的改动 · check=结构化文件工具足迹内 · alert=未被结构化文件工具记录',
  label,
  detail,
  count,
  totals: (count: number, added: number, deleted: number) => `${count} files · +${added} −${deleted}`,
  report: (result: WorkspaceDiffState, untouched: number): string => {
    if (!result || result.status !== 'captured') return `- **git diff**：${detail(result)}`
    if (!result.files.length) return '- **git diff**：无改动'
    return `- **git diff**：${result.files.length} 文件${untouched ? `（${untouched} 未经工具标记）` : ''}`
  }
}
