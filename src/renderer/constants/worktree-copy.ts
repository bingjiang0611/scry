import type { WorkspaceDependencyReason, WorkspaceDependencyResult } from '@shared/workspace-selection-input'
import type { WorktreeSnapshotEntry } from '@shared/worktree-snapshot'

const reasons: Record<WorkspaceDependencyReason, string> = {
  disabled: '当时已关闭依赖复用',
  unsupported: '没有可识别的依赖锁文件，或项目布局暂不支持',
  'not-installed': '未找到已安装的依赖和匹配的缓存',
  mismatch: '安装记录与目标分支不匹配',
  unsafe: '依赖中有受限文件、外部链接或超出大小限制的内容',
  unavailable: '无法安全地复制依赖',
  unknown: '上次准备中断，依赖状态未确认'
}

const count = (value: number) => value.toLocaleString('zh-CN')
const volume = (n: number) => n < 1024 ? count(n) + ' B' : n < 1024 ** 2
  ? Math.ceil(n / 1024) + ' KiB' : (n / 1024 ** 2).toFixed(1) + ' MiB'

export function dependencySummary(result: WorkspaceDependencyResult): string {
  if (result.status === 'skipped') return result.reason === 'unknown'
    ? reasons.unknown : `创建时未复用依赖（${reasons[result.reason]}）`
  const source = result.source === 'cache' ? '缓存' : '本地项目'
  return `创建时从${source}复用了 ${count(result.files)} 个依赖文件`
}

export const worktreeCopy = {
  entry: '工作树',
  title: '工作树与快照',
  loading: '正在读取工作树…',
  refresh: '刷新',
  cancel: '取消',
  preparing: '正在复用可用的依赖',
  verifying: '正在核对工作区',
  reuse: '新建工作树时复用依赖',
  reuseHint: '本项目的工作树共用此设置。仅复制本地已有、锁文件匹配的依赖，不运行安装脚本。',
  badge: (result: WorkspaceDependencyResult) => result.status === 'reused' ? '已复用依赖'
    : result.reason === 'unknown' ? '依赖待核查' : '未复用依赖',
  clear: '清除缓存',
  clearHint: '只删除本项目的依赖缓存，保留所有工作树中的文件。',
  cleared: '已清除依赖缓存。现有工作树未变更。',
  emptyCache: '尚无依赖缓存',
  cacheUnavailable: '无法读取依赖缓存。可尝试清除缓存。',
  preferenceUnavailable: '无法读取项目设置，依赖复用已暂停。重新开启可保存设置。',
  snapshotsUnavailable: '无法读取本地快照。请检查存储目录后刷新。',
  cache: (bytes: number, when: number) => `缓存文件合计 ${volume(bytes)} · ${new Date(when).toLocaleString('zh-CN')}`,
  snapshots: '本地快照',
  save: '保存快照',
  saved: '已保存当前工作树快照',
  restored: '已恢复快照。原有改动已另存为自动备份。',
  removed: '已删除快照',
  empty: '尚未保存快照',
  automatic: '自动备份',
  snapshotHint: '保存暂存内容、未暂存改动和未被忽略的新文件。每棵工作树最多 30 份，恢复时需要保留一个备份名额。',
  snapshotDate: (value: WorktreeSnapshotEntry) => 'unreadable' in value
    ? '快照信息无法读取' : new Date(value.createdAt).toLocaleString('zh-CN'),
  snapshotMeta: (value: WorktreeSnapshotEntry) => 'unreadable' in value
    ? `编号 ${value.id} · 无法恢复或新建工作树`
    : `${value.branch ?? 'HEAD'} · ${value.head.slice(0, 8)} · ${value.files} 个文件`,
  restore: '恢复',
  restoreConfirm: '恢复快照',
  restoreHint: '先备份当前改动，再恢复文件和暂存区。未包含在快照中的新文件会保留。不会切换分支。',
  incompatible: '当前分支或提交已变化。可以从此快照新建工作树。',
  remove: '删除',
  deleteConfirm: '删除快照',
  deleteHint: '删除后无法恢复这份快照。工作树中的文件不会改变。',
  fork: '新建工作树',
  forkHint: '从快照的提交和改动创建独立分支，不切换当前会话。',
  forkDone: (branch: string, result?: WorkspaceDependencyResult) =>
    `已创建 ${branch}。${result ? dependencySummary(result) + '。' : ''}新建会话时可在工作区列表中选择它。`,
  branch: '新分支名称',
  working: '正在处理…',
  conflict: '工作树状态已变化，请刷新后重新选择快照。',
  noHead: '请先完成首次提交，再保存快照。',
  fail: (error: unknown) => error instanceof Error ? error.message : '操作结果未确认，请刷新工作树后核查。'
} as const
