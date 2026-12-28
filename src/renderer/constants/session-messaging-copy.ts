export const SESSION_MESSAGING_COPY = {
  grant: { desktop: '需在桌面确认' },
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
  }
} as const

export const COLLABORATION_COPY = {
  title: '会话协作',
  root: '主会话',
  current: '当前',
  back: '返回主会话',
  recent: '最近动态',
  otherRoots: '其他进行中的协作',
  finishedRoots: '已结束的协作',
  activeTasks: (count: number) => `${count} 个任务`,
  open: (count: number) => `查看 ${count} 个协作会话`,
  total: (count: number) => `${count} 个协作会话`,
  stop: '停止协作',
  stopping: '正在停止',
  enable: { title: '跨会话协作已关闭', hint: '开启后，同工作区的会话可以自动协作。', action: '开启跨会话协作', pending: '正在开启' },
  stopFailed: '未能停止协作',
  confirm: (count: number) => `停止这组协作中的 ${count} 个任务？主会话和你手动发起的任务会继续运行。`,
  unavailable: '无法打开此会话',
  untitled: '未命名会话',
  status: { pending: '待启动', running: '运行中', queued: '排队中', waiting: '等待中', completed: '已完成', failed: '失败', stopping: '停止中', stopped: '已停止', lost: '已失联', unknown: '状态未知' }
} as const
