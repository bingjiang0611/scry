export const RESTART_NOTE_COPY = {
  title: '上次后台任务的结果未知',
  hint: '点“继续”会请助手先核实进度，再处理未完成的工作。',
  label: '后台任务提示',
  messageHint: '无法核对原任务或权限。请直接发送下一条消息，系统会附上提示。',
  continue: '继续',
  continuing: '正在继续',
  refused: (reason: string) => {
    if (reason === 'session_run_active') return '会话仍在运行。请等这一轮结束后再试。'
    if (reason === 'provider_authenticating') return '正在验证登录状态。请稍后重试。'
    return '提交未成功，提示已保留。请稍后重试。'
  },
  unconfirmed: '无法确认是否已提交。请先核对会话记录。',
  unavailable: '当前会话不可用。请重新打开会话。',
  noPendingNote: '这条重启提示已经用过了，不会再发一次'
} as const
