// D1 宿主队列的全部用户可见文案。这里的每一条都在说「宿主现在会怎么处理」，
// 不描述本窗口的乐观队列：挂起的条目不会自己发出去，这必须写在用户看得见的地方。
export const HOST_QUEUE_COPY = {
  title: '宿主队列',
  hint: '宿主按这个顺序发送；挂起的条目要确认后才会发出',
  // D1: a device reads the same queue but does not own it. Saying so beats leaving a row with no
  // controls, which reads as a missing feature rather than a boundary.
  readOnly: '只读：要调整队列，请在运行这台会话的 Mac 上操作',
  listLabel: (count: number) => `宿主队列，共 ${count} 条`,
  position: (index: number) => `第 ${index} 位`,
  held: '已挂起，不会自动发送',
  release: '放行这一条',
  releaseLabel: (position: number) => `放行宿主队列第 ${position} 位`,
  releasing: '正在放行',
  releaseRefused: (reason: string) => `宿主拒绝放行：${reason}`,
  fromAgent: '由 Agent 排队',
  empty: '宿主队列为空',
  loading: '正在读取宿主队列',
  unavailable: (reason: string) => `读不到宿主队列：${reason}`,
  unknownSession: '宿主没有这个会话的记录，队列未知',
  unknownHint: '这不代表没有排队；宿主确认后会显示真实顺序',
  noPrompt: '（这条没有提示词预览）',
  rowLabel: (position: number, held: boolean) =>
    held ? `宿主队列第 ${position} 位，已挂起` : `宿主队列第 ${position} 位`,
  // D1: the queue keeps the actions it had when it lived only in this window. Each one states the
  // reason it cannot act instead of hiding, so a missing button never looks like a missing feature.
  moveUp: '上移',
  moveDown: '下移',
  moveUpLabel: (position: number) => `把宿主队列第 ${position} 位移到更前`,
  moveDownLabel: (position: number) => `把宿主队列第 ${position} 位移到更后`,
  edit: '编辑',
  editPending: 'Steer 正在提交，不能编辑',
  editLabel: (position: number) => `编辑宿主队列第 ${position} 位`,
  steerPending: '插话中：这一条暂不派发',
  steerUnknown: '回执未知：这一条被挂起，不会自动发送；请改回排队或删除',
  steerUnknownBlocks: '它后面的消息会一起等；处理这一条才会继续',
  steerRejected: (reason: string) => `插话被拒绝：${reason}；已放回原位`,
  requeue: '改回排队',
  requeueLabel: (position: number) => `把宿主队列第 ${position} 位改回排队`,
  steerAttachmentsUnsupported: '带附件的消息不支持插话',
  steerUnavailable: (reason: string) => `当前运行不能插话：${reason}`,
  imagesOnly: (count: number) => `${count} 张图片`,
  attachmentsTitle: (count: number) => `${count} 个附件`,
  editNeedsBody: '宿主只保留了预览，无法在别处编辑这条',
  cancelEdit: '取消编辑',
  // Editing a host entry rewrites it in place: it does not move to the tail, and it says so.
  editingHint: (position: number) => `编辑宿主队列第 ${position} 条 · 发送即改写这一条 · 自动发送会先跳过这条`,
  steer: '插话',
  // The per-row button text; the aria label above says which row it acts on.
  steerLabelShort: '插话',
  steerLabel: (position: number) => `把宿主队列第 ${position} 位作为插话发给当前运行`,
  remove: '删除',
  removeLabel: (position: number) => `删除宿主队列第 ${position} 位`,
  removeUnknownLabel: (position: number) => `删除宿主队列第 ${position} 位（保留未知回执）`,
  removeUnknown: '仅移出等待队列，保留未知回执；不会撤回或重发此消息',
  removePending: '插话正在提交；完成前不能删除',
  removing: '正在删除',
  saving: '正在保存',
  writeRefused: (reason: string) => `宿主拒绝了这次队列修改：${reason}`,
  stalePreload: '当前 Scry preload 不支持队列修改，请重启到当前版本',
  editOpened: '已把该条正文放到输入框；发送即保存为新的队列内容',
  moved: '已调整顺序'
} as const
