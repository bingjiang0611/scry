/** Visible text for the development entrance tuning panel. */
export const ENTER_TUNING_COPY = {
  title: '入场调参',
  speed: '速度',
  replay: '重播',
  reset: '重置',
  copy: '复制 token',
  copied: '已复制',
  copyFailed: '复制失败',
  plotLabel: '进度 / 时间',
  plotPeak: (percent: number, ms: number): string => `过冲 +${percent.toFixed(1)}% · ${Math.round(ms)}ms`,
  plotSettled: '无过冲',
  kinds: {
    menu: '菜单',
    submenu: '子菜单',
    panel: '居中面板',
    tooltip: '悬停卡',
    content: '折叠内容',
    list: '列表',
    toast: '通知',
    view: '页面'
  },
  rows: {
    squash: '挤压',
    scale: '起始缩放',
    damping: '阻尼比',
    bounce: '回弹',
    offset: '回位',
    duration: '时长',
    lag: '内容延迟',
    stagger: '错峰'
  },
  speedOptions: [
    { value: '1', label: '1x', title: '正常速度' },
    { value: '0.25', label: '0.25x', title: '慢放，便于观察' }
  ]
} as const