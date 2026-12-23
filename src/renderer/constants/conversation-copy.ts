/**
 * 会话视图自己的用户可见文案。
 *
 * 单独成文件是因为共享字典 `constants/copy.ts` 已经贴着 20 KB 上限：会话相关的文案继续
 * 堆在里面会把它顶出去。语义上仍然是同一份字典的一部分，视图只 import 这里。
 */
export const CONVERSATION_COPY = {
  archived: '对话已存档，不在侧栏列出；恢复后可继续发送。',
  deletedRetained: '逻辑对话已删除；上次保留的共享副本可重新核对。正文不可用。草稿仍保留。',
  deleted: '对话副本已删除。正文不可用。草稿仍保留。',
  deleting: '删除未完成，正文不可用。草稿仍保留。',
  restore: '恢复',
  deleteCopies: '删除副本…',
  continueCleanup: '继续清理…',
  verifyRetained: '核对保留副本…',
  refresh: '刷新状态',
  copyDraft: '复制保留的草稿',
  copied: '已复制保留的草稿。',
  stopUnknown: '运行已结束或无法停止。',
  deletionScope: '删除回执与保留范围',
  // 同时最多两个可见实时流：只能请用户关掉另一个**视图**。运行本身不会被中断，
  // 写成「关闭/停止会话」会让人以为要去打断正在跑的任务。
  // C1a 的降级文案：缺口条数只有在真的丢过事件时才报。
  traceDegraded: (skipped: number): string => skipped > 0 ? `实时视图已降级 · 缺 ${skipped} 条` : '实时视图已降级',
  liveStreamLimited: '同时只能实时显示两个视图的运行输出。请先关闭另一个正在查看运行的视图；两个运行本身都不会被中断。',
  // 发送回执的结果文案：只描述权威记录证明了什么。
  pendingSettledAccepted: '已确认发送；待核对内容已清理。',
  pendingUnknownRestored: (reason: string): string =>
    `上一轮发送结果未知${reason ? `（${CONVERSATION_COPY.sendRefusal(reason)}）` : ''}；原文与图片已放回输入框，确认后可重新发送。`,
  pendingUnknownKept: (reason: string): string =>
    `上一轮发送结果未知${reason ? `（${CONVERSATION_COPY.sendRefusal(reason)}）` : ''}；当前草稿保持不变，上一轮原文仍保留在待核对记录中；清空输入框后可恢复。`,
  pendingCheckFailed: (reason: string): string => `核对发送状态失败：${reason}`,
  pendingDuplicate: '已找到原发送记录，没有再次发送。',
  pendingDispatchUnknown: '发送结果尚未确认。原文与图片已保留，不会自动重发。',
  pendingNotSent: '已确认没有发送：宿主在投递前拒绝了本次请求。原文与图片已保留，可显式重发。',
  // 内部拒绝码只给日志和记录用，展示给用户时说清楚发生了什么。
  sendRefusal: (reason: string): string => {
    if (reason === 'illegal_transition') return '发送记录出现序号冲突，请刷新后重新发送。'
    if (reason === 'invalid_target') return '发送目标已失效，请刷新后重新发送。'
    return reason
  },
  // 历史 Pi Agent（如内置 `pi:rotom`）本身不是已登记的 Agent Profile，不能直接发送。
  // 这个启动器不可直接被选中：既可能是还没登记，也可能是同一启动器登记了多个 Profile。
  piProfileNotRegistered: (agentLabel: string): string =>
    `无法发送：${agentLabel} 还不是可选中的已登记 Pi Profile，或同一启动器登记了多个 Profile。请在 Agent 菜单里选择同一启动器的单个 Pi Profile；当前对话和草稿已保留。`,
  // 旧捕获迁移的来源是当时记录的启动器身份，不能改写成已登记 Profile（宿主按记录身份匹配）。
  // 新增 Profile 也不会把那段历史变成该 Profile 的记录，所以只给出真正可行的下一步。
  legacyPiSourceNotMigratable: (agentLabel: string): string =>
    `无法迁移：这段 Pi 会话记录的历史启动器身份 ${agentLabel} 不是已登记的 Agent Profile，不能作为迁移来源；新增 Profile 也不会改写已有记录。请在已登记的 Pi Profile 下新建对话；当前对话和草稿已保留。`
} as const
