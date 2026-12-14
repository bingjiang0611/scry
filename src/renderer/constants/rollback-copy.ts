// D5 倒回的全部用户可见文案。倒回会覆盖工作树，所以文案只承诺它真的会做的事：
// 恢复宿主记下的检查点；未提交的改动是否保留取决于当时的检查点，不在这里替它打包票。
export const ROLLBACK_COPY = {
  action: '倒回到检查点',
  label: (runId: string) => `把这次运行的工作树倒回到检查点（run ${runId}）`,
  confirmTitle: '倒回会重写工作树',
  confirmBody: '从宿主记下这次运行的检查点恢复；之后在同一工作树里的改动会被覆盖。',
  confirmRun: (runId: string) => `要倒回的运行：${runId}`,
  confirmAction: '确认倒回',
  cancelAction: '取消',
  working: '正在倒回',
  busy: '这一轮还在跑，结束后才能倒回',
  done: '已倒回检查点',
  refused: (reason: string) => `宿主拒绝倒回：${reason}`,
  unknown: '结果未知：请先核对宿主，重复提交可能导致第二次重写',
  noCheckpoint: '这次运行没有可用的检查点',
  noRun: '没有可倒回的运行',
  unavailable: '宿主不支持倒回'
} as const

// G6「从这里倒回对话」: 作废这一轮及之后尚未发出的消息，并把与 Provider 的交接进度退回到这一轮之前。
// 文案只承诺这一件事：原生历史的分叉和对话记录的截断还没有实现，写进去就等于骗人。
export const REWIND_COPY = {
  action: '从这里倒回对话',
  label: (runId: string) => `作废这一轮之后的排队消息，交接进度回到这一轮之前（run ${runId}）`,
  confirmTitle: '倒回会作废之后的排队消息',
  confirmBody: '这一轮和之后尚未发出的消息会作废，与 Provider 的交接进度退回到这一轮之前。已生成的对话记录和工作树不受影响。',
  confirmRun: (runId: string) => `要倒回的运行：${runId}`,
  confirmAction: '确认倒回',
  cancelAction: '取消',
  working: '正在倒回对话',
  busy: '有运行还在进行，结束后才能倒回',
  done: '已倒回：之后的排队消息已作废',
  refused: (reason: string) => `宿主拒绝倒回：${reason}`,
  unknown: '结果未知：请先核对宿主，重复提交可能作废更多轮次',
  noRun: '没有可倒回的轮次',
  noBoundary: '这一轮没有可用的原生分叉边界',
  unsupported: '这个 Provider 不支持从对话中间倒回'
} as const
