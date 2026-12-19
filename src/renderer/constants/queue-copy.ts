// 排队消息块的全部用户可见文案。Steer 的状态文案与证据语义绑定：
// pending/unknown 不是「稍后再试」，而是「已经交出去，不能撤销」。
export const QUEUE_COPY = {
  // D1: the queue is the host's, so a refused write is a host answer, not a local undo.
  hostWriteRefused: (reason: string) => `宿主拒绝了这次队列修改：${reason}`,
  hostQueueUnavailable: '当前 Scry preload 不支持修改宿主队列，请重启到当前版本',
  title: '本机待交付',
  hint: '尚未收到宿主回执；按序提交',
  listLabel: (count: number) => `排队中的消息，共 ${count} 条`,
  imagesOnly: (count: number) => `${count} 张图片`,
  attachmentsTitle: (names: string[]) => names.join('\n'),
  steer: 'Steer',
  steerPending: '提交中',
  steerLabel: (label: string, index: number) => `${label}：队列第 ${index} 条消息`,
  steerUnavailable: (reason: string) => `Steer 不可用：${reason}`,
  remove: '移除排队消息',
  removeLabel: (index: number) => `移除队列第 ${index} 条消息`,
  edit: '编辑这条消息',
  editLabel: (index: number) => `编辑队列第 ${index} 条消息`,
  editTitle: '把这条消息放回输入框修改；发送后移到队尾',
  editTitleDraft: '输入框里已有内容：先发送或清空，再编辑队列消息',
  // 「移到队尾」和「自动发送会跳过这条」都是行为变化，必须写在用的地方。
  editingHint: (index: number) => `编辑队列第 ${index} 条 · 发送后移到队尾 · 自动发送会先跳过这条`,
  cancelEdit: '取消编辑',
  saveInlineEdit: '保存并移到队尾',
  inlineEditHint: '保存后移到队尾 · 不覆盖主输入框草稿',
  editClaimed: '这条消息正在提交，完成前不能编辑',
  editMissing: '这条消息已不在队列，已作为新消息排到队尾',
  editedMoved: '编辑后已移到队尾'
} as const
