// 跨会话消息的全部用户可见文案：来源徽标、出站卡片、授权弹窗与会话头开关。
// 每条都在说清「谁发给谁」和「现在处于哪一步」，被拒绝时给出错误码来源。

export const SESSION_MESSAGING_COPY = {
  unknownSession: '未知会话',
  badge: {
    prefix: '来自',
    suffix: '的 agent',
    open: (title: string) => `查看「${title}」发来的这条消息`
  },
  card: {
    title: '跨会话消息',
    to: '目标',
    mode: '模式',
    delivery: '投递',
    hop: '跳数',
    run: '运行',
    queuePosition: (position: number) => `排队第 ${position} 位`,
    rejected: (code: string) => `被拒绝，错误码 ${code}`
  },
  mode: {
    auto: '自动',
    immediate: '立即',
    queue: '排队',
    steer: '插话',
    restart: '重启'
  },
  delivery: {
    pending: '投递中',
    started: '已开始',
    queued: '已排队',
    steered: '已插话',
    restarted: '已重启',
    rejected: '被拒绝'
  },
  grant: {
    title: '允许跨会话消息？',
    body: (caller: string, target: string) => `「${caller}」里的 agent 想给「${target}」发消息。`,
    scope: '只影响这一对会话；允许后可以随时撤销。拒绝会直接退回发起方。',
    waiting: '待确认',
    desktop: '需在桌面确认',
    failed: '未能发送消息。请检查授权状态后重试。',
    expired: '确认已过期，消息未发送。',
    once: '仅这次',
    onceHint: '只放行这一条，之后再问',
    session: '本会话',
    sessionHint: '这对会话之后的 agent 消息不再询问',
    deny: '拒绝',
    denyHint: '不放行这一条，也不记住任何授权'
  },
  grants: {
    title: '已允许的会话',
    empty: '还没有允许任何会话',
    revoke: '撤销授权',
    revoked: '已撤销',
    created: (at: string) => `${at} 起允许`
  },
  header: {
    toggle: '跨会话消息',
    on: '开',
    off: '关',
    offHint: '已关闭。重新开启后，首次发送仍需确认。',
    stopAll: '停止全部',
    stopAllHint: (pending: number) => (pending > 0 ? `停止由 agent 发起的 ${pending} 项工作` : '当前没有由 agent 发起的工作'),
    stopping: '正在停止',
    stopped: '已发出停止'
  }
} as const
