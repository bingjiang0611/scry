export const PROJECT_CHAT_COPY = {
  empty: { status: 'project-main', title: '项目主对话', detail: '说说你想完成什么。任务分派后，可在这里跟进进度，或打开工作线程直接追问。' },
  open: (name: string) => `打开「${name}」的主对话`,
  expand: (name: string) => `展开工作线程 · ${name}`,
  collapse: (name: string) => `收起工作线程 · ${name}`,
  unsupported: '当前主机不支持项目主对话，请更新 Scry。',
  missing: '项目主对话已变化，请重新打开项目。',
  changed: '任务或会话已变化，请刷新后再试。',
  openFailed: (reason: string) => `未能打开主对话。${reason}`,
  summaryFailed: (reason: string) => `未能读取分派进度。${reason}`,
  tasks: '分派任务',
  refresh: '刷新分派进度',
  claude: 'Claude 在 Scry 中不支持自动分派。需要分派任务时，请在输入框的 Agent 菜单切换。',
  disabled: '主对话的会话间消息已关闭，暂时无法分派任务。',
  total: (count: number, more: boolean) => `分派任务 ${count}${more ? '+' : ''}`,
  blockers: (count: number) => `${count} 待处理`,
  unavailable: '暂时无法打开此会话',
  more: '仅显示部分任务',
  status: {
    pending: '正在创建', waiting: '等待中', blocked: '待处理', completed: '已完成',
    failed: '失败', unknown: '结果未知', stopped: '已停止', taken_over: '已接管', revoked: '已撤销'
  },
  working: '运行中',
  background: '后台任务运行中',
  blocker: { question: '等待回答', approval: '等待审批', message_approval: '等待消息授权' },
  delivery: { pending: '结果待回送', delivered: '已安排回送', confirmed: '已确认接收', revoked: '结果回送已撤销' }
} as const
