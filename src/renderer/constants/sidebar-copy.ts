import { SHORT_PROVIDER_LABELS } from './provider-copy'

export const SIDEBAR_SESSION_COPY = {
  providers: SHORT_PROVIDER_LABELS,
  legacy: '历史?',
  noPreview: '(无预览)',
  unread: '有新结果，未查看',
  waiting: '等待你的回答',
  answer: '待回答',
  running: '正在运行',
  actions: '会话操作',
  moreGlyph: '···',
  sessionActions: (preview: string) => `会话操作：${preview || '(无预览)'}`,
  unpin: '取消置顶',
  pin: '置顶会话',
  pinSession: (preview: string, pinned: boolean) => `${pinned ? '取消置顶' : '置顶会话'}：${preview || '(无预览)'}`,
  archiveRunning: '存档并停止运行，取消排队消息',
  archive: '存档会话（取消排队消息）',
  archiveSession: (preview: string) => `存档会话：${preview || '(无预览)'}`,
  worktree: 'Worktree 会话'
} as const

export const SIDEBAR_RUN_COPY = {
  completed: '已完成',
  finishing: '正在结束',
  outcomes: {
    failed: '运行失败',
    cancelled: '已取消',
    interrupted: '已中断'
  }
} as const

export const SIDEBAR_CONVERSATION_COPY = {
  untitled: '未命名会话',
  actions: '对话操作',
  conversationActions: (title: string) => `对话操作：${title}`,
  moreGlyph: '···',
  pin: '置顶对话',
  unpin: '取消置顶',
  pinConversation: (title: string, pinned: boolean) => `${pinned ? '取消置顶' : '置顶对话'}：${title}`,
  archive: '存档对话（取消排队消息）',
  archiveConversation: (title: string) => `存档对话：${title}`,
  rename: '重命名',
  running: '运行中',
  waiting: '需回答',
  copiesToVerify: '副本待核对',
  deleting: '删除未完成',
  needsCheck: '需核对',
  turns: (count: number) => `${count} 轮`
} as const

export const SIDEBAR_PROJECT_COPY = {
  searchPlaceholder: '搜索会话或项目',
  searchToggle: '搜索项目与会话',
  collapseSidebar: '收起侧栏',
  expandSidebar: '展开侧栏',
  newSession: '新建会话',
  workbench: '工作台',
  settings: '设置',
  activityView: '动态视图',
  returnToProjects: '返回项目视图',
  pinned: '置顶',
  projects: '项目',
  noProjects: '还没有项目',
  clearSearch: '清除搜索',
  chooseFolder: '选择文件夹',
  retryProjects: '重试',
  projectsReadFailedTitle: '没能读取本机项目',
  projectQueryEmpty: (query: string) => `没有与「${query}」匹配的项目或会话`,
  projectsReadFailed: (reason: string) => `无法读取项目列表：${reason}`,
  catalogReadFailed: '没能读取会话索引状态',
  catalogDegraded: '会话索引已从备份恢复；下一次成功写入会修复主索引。',
  catalogUnavailable: '会话索引暂不可用',
  projectsLoading: '正在读取项目和会话…',
  noMatches: '无匹配项目或会话',
  noSessionMatches: '无匹配会话',
  projectLabel: (name: string, cwd: string) => `${name} · ${cwd || '未关联工作目录'}`,
  newChat: (name: string) => `在 ${name} 中新建会话`,
  newChatAction: '新建会话',
  newChatLabel: (name: string, cwd: string) => `在 ${name} 中新建会话 · ${cwd}`,
  manage: (name: string) => `管理项目 ${name}`,
  manageLabel: (name: string, cwd: string) => `管理项目 ${name} · ${cwd}`,
  moreGlyph: '···',
  closeGlyph: '×',
  rename: '编辑项目名称',
  removeTitle: (name: string) => `移除“${name}”？`,
  displayName: '显示名称',
  cancel: '取消',
  save: '保存',
  remove: '移除项目',
  pin: '置顶项目',
  unpin: '取消置顶项目',
  reveal: '在 Finder 中显示',
  removeHint: '只会移除 Scry 中的项目入口，不会删除目录、Git 仓库、会话历史或分析数据。'
} as const

export const SIDEBAR_TAB_COPY = {
  label: '侧栏分区',
  sessions: '会话',
  scheduling: '调度',
  views: '会话视图',
  byProject: '按项目',
  byActivity: '按动态',
  projectsViewLabel: '按项目查看会话',
  activityViewLabel: '按动态查看会话',
  searchSessions: '搜索会话或项目',
  searchScheduling: '搜索项目或工作线程'
} as const

export const SIDEBAR_SCHEDULING_COPY = {
  localHost: '本机',
  hosts: '执行机',
  loadFailed: (reason: string) => `未能读取工作线程：${reason}`,
  loading: '正在读取工作线程…',
  emptyThreads: '还没有工作线程',
  emptyProjects: '还没有可调度的项目',
  emptySearch: (query: string) => `没有与「${query}」匹配的项目或工作线程`,
  clearSearch: '清除搜索',
  openMain: (name: string) => `打开 ${name} 主对话`,
  expandThreads: (name: string, host: string) => `展开 ${name} 的工作线程 · ${host}`,
  collapseThreads: (name: string, host: string) => `收起 ${name} 的工作线程 · ${host}`,
  newOrdinary: (name: string, host: string) => `在 ${name} 新建普通会话 · ${host}`,
  openTask: (title: string, project: string, host: string) => `打开工作线程：${title} · ${project} · ${host}`,
  taskUnavailable: '暂时无法打开此会话',
  retry: '重试',
  more: '仅显示部分工作线程',
  partialSearch: '仅搜索了部分工作线程',
  hostExpanded: (host: string) => `收起 ${host}`,
  hostCollapsed: (host: string) => `展开 ${host}`,
  hostConnected: '已连接',
  hostState: (label: string) => `执行机：${label}`
} as const
