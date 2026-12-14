// Redesign draft: the proposed geometry for all 48 names.
// Every path is authored on the same keylines: 24 viewBox, stroke 1.5, round cap/join,
// closed shapes 3..21 (18px), circles r9, open glyphs 14px span, carets 6x12.
export const SPEC = {
  viewBox: '0 0 24 24',
  stroke: 1.5,
  cap: 'round',
  join: 'round',
  live: '2..22',
  boxes: '3..21 (18px), r2',
  circles: 'r9 (3..21)',
  openGlyphs: '14px span (5..19)',
  carets: '6 x 12'
}

// kind: kept | retuned (same idea, geometry normalized) | redrawn (new or corrected construction)
export const NEXT = {
  plus: { kind: 'kept', note: '14px cross, already on keyline', d: '<path d="M12 5v14M5 12h14"/>' },
  minus: { kind: 'kept', note: '', d: '<path d="M5 12h14"/>' },
  x: { kind: 'kept', note: '12x12, optically matched to check', d: '<path d="M18 6 6 18M6 6l12 12"/>' },
  check: { kind: 'kept', note: '14x10.5', d: '<path d="m5 13 4 4L19 7"/>' },
  chevronRight: { kind: 'kept', note: '6x12 caret', d: '<path d="m9 6 6 6-6 6"/>' },
  chevronDown: { kind: 'kept', note: '12x6 caret', d: '<path d="m6 9 6 6 6-6"/>' },
  chevronUp: { kind: 'kept', note: '12x6 caret', d: '<path d="m6 15 6-6 6 6"/>' },

  folder: {
    kind: 'redrawn',
    note: '旧版是手拼的箱体，斜切处厚度不均；改成一条闭合轮廓，18x14.5，r2',
    d: '<path d="M3 8.5V7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8l1.3 1.7H19a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>'
  },
  file: {
    kind: 'redrawn',
    note: '旧版顶到 2..22 出血，折角线 9px 太长；收进 3..21，r2',
    d: '<path d="M13 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V10Z"/><path d="M13 3v7h7"/>'
  },
  search: {
    kind: 'retuned',
    note: '圆从 r7 放大到 r7.5，手柄跟着延长，14px 下更认得出',
    d: '<circle cx="10.5" cy="10.5" r="7.5"/><path d="m16 16 4.5 4.5"/>'
  },
  trash: {
    kind: 'redrawn',
    note: '去掉两条内壁竖线（11px 下会糊成一块），保留盖+锥形桶身',
    d: '<path d="M4 7h16"/><path d="M9.5 7V4.5h5V7"/><path d="M6.5 7l.9 11.6A2 2 0 0 0 9.4 20.5h5.2a2 2 0 0 0 2-1.9L17.5 7"/>'
  },
  archive: {
    kind: 'redrawn',
    note: '盖用 r1.5 的独立矩形，桶身左右各留 2px，11px 下还能分层',
    d: '<rect x="3" y="4.5" width="18" height="5" rx="1.5"/><path d="M5 9.5v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8"/><path d="M10 13.5h4"/>'
  },
  box: {
    kind: 'redrawn',
    note: '语义是「被注入的 skill 内容」，改用层叠符号；旧版六边形和 cube 14px 下几乎一样 —— 需要你确认',
    d: '<path d="m12 3.5 8.5 4.2-8.5 4.2-8.5-4.2Z"/><path d="m3.5 12 8.5 4.2 8.5-4.2"/><path d="m3.5 16.4 8.5 4.2 8.5-4.2"/>'
  },
  cube: {
    kind: 'redrawn',
    note: '线框立方体，顶点按 18x17.6 摆，中心 Y 三条棱等长',
    d: '<path d="M12 3.2 20.6 7.6v8.8L12 20.8 3.4 16.4V7.6Z"/><path d="M12 12 20.6 7.6M12 12 3.4 7.6M12 12v8.8"/>'
  },
  pin: {
    kind: 'redrawn',
    note: '旧版是 feather 原版去掉针杆，形状发闷；改成有杆的图钉',
    d: '<path d="M9 3.5h6l-.8 6.6a2 2 0 0 0 .5 1.7l3.3 3a1 1 0 0 1-.7 1.7H6.7A1 1 0 0 1 6 14.8l3.3-3a2 2 0 0 0 .5-1.7Z"/><path d="M12 16.5V21"/>'
  },
  settings: {
    kind: 'redrawn',
    note: '旧版 24 齿轮路径在 11/14px 下是一团；改双滑杆，14px 仍可辨，且和 filter 不再撞形',
    d: '<path d="M3.5 7.5h8.5M17 7.5h3.5M3.5 16.5h3.5M12 16.5h8.5"/><circle cx="14.5" cy="7.5" r="2.5"/><circle cx="9.5" cy="16.5" r="2.5"/>'
  },
  tool: {
    kind: 'redrawn',
    note: '旧版像回形针；换成开口扳手，斜杆角度 45°',
    d: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>'
  },
  globe: {
    kind: 'redrawn',
    note: '旧版用两段固定弧冒充经线，渲染成一条缝；改成真正的 ellipse',
    d: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18"/><ellipse cx="12" cy="12" rx="4" ry="9"/>'
  },
  branch: {
    kind: 'redrawn',
    note: '旧版右侧路径 a6 6 0 0 0 6-6 收不回来；改成上节点向下并入主线',
    d: '<circle cx="7" cy="5.5" r="2"/><circle cx="7" cy="18.5" r="2"/><circle cx="17" cy="5.5" r="2"/><path d="M7 7.5v9"/><path d="M17 7.5v2.5a4 4 0 0 1-4 4H7"/>'
  },
  diff: {
    kind: 'redrawn',
    note: '旧版两根竖线加箭头，14px 下读成「||」；改成中线 + 左上加号、右下减号',
    d: '<path d="M12 3.5v17"/><path d="M5 8.5h4.5M7.25 6.25v4.5"/><path d="M14.5 15.5h4.5"/>'
  },
  filter: {
    kind: 'redrawn',
    note: '旧版是三条等长横线，其实是汉堡菜单；改回漏斗',
    d: '<path d="M3.5 5.5h17l-6.5 7v6.5l-4 2.5v-9Z"/>'
  },
  grid: {
    kind: 'retuned',
    note: '旧版只有 3 格且直角；补第 4 格，全部 r2',
    d: '<rect x="3" y="3" width="8" height="8" rx="2"/><rect x="13" y="3" width="8" height="8" rx="2"/><rect x="3" y="13" width="8" height="8" rx="2"/><rect x="13" y="13" width="8" height="8" rx="2"/>'
  },
  overview: {
    kind: 'retuned',
    note: '旧版 4 格是直角且 4..20 不对称；改成 3..21 对齐的 bento，全部 r2',
    d: '<rect x="3" y="3" width="8" height="11" rx="2"/><rect x="13" y="3" width="8" height="6" rx="2"/><rect x="13" y="11" width="8" height="10" rx="2"/><rect x="3" y="16" width="8" height="5" rx="2"/>'
  },
  summary: {
    kind: 'redrawn',
    note: '旧版一条横线穿过两个圆，构图打架；改成圆点 + 三级缩进的清单',
    d: '<path d="M9 6.5h11.5M9 12h11.5M9 17.5h11.5"/><path d="M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01"/>'
  },
  alert: {
    kind: 'redrawn',
    note: '旧版顶到 1.8..22.2 出血且圆角靠路径模拟；改成直线三角 + round join',
    d: '<path d="M12 3.6 20.6 19.4H3.4Z"/><path d="M12 9.4v4"/><path d="M12 16.6h.01"/>'
  },
  info: {
    kind: 'retuned',
    note: '旧版 r10 顶满 2..22，比 clock 的 r9 明显大一圈；统一 r9',
    d: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5"/><path d="M12 7.8h.01"/>'
  },
  clock: { kind: 'kept', note: 'r9 已在 keyline 上', d: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5.2l3.2 2.4"/>' },
  lock: {
    kind: 'retuned',
    note: '旧版 11..22 偏下出血；居中到 3..21，锁体 r2',
    d: '<rect x="4" y="10.5" width="16" height="10.5" rx="2"/><path d="M7.5 10.5V7.6a4.5 4.5 0 0 1 9 0v2.9"/>'
  },
  square: {
    kind: 'redrawn',
    note: '「停止本轮」应该是实心块；描边方块 11px 下读不出语义',
    d: '<rect x="6" y="6" width="12" height="12" rx="3" fill="currentColor" stroke="none"/>'
  },
  image: {
    kind: 'redrawn',
    note: '旧版山线 y=19 压在边框上，圆点 r2 偏大；山线收进框内',
    d: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.6"/><path d="m3.5 17.5 5-5 3.5 3.5L16.5 11 20.5 15"/>'
  },
  send: {
    kind: 'retuned',
    note: '旧版 2..22 出血；整体收到 3..21',
    d: '<path d="m21 3-6.6 18-3.6-7.8L3 9.6Z"/><path d="M21 3 10.8 13.2"/>'
  },
  arrowUp: { kind: 'kept', note: '14px 开口字形，已在 keyline 上', d: '<path d="M12 19V5m-7 7 7-7 7 7"/>' },
  terminal: {
    kind: 'retuned',
    note: '提示符改 3px 折角，下划线右移，11px 下不粘连',
    d: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7.5 9.5 3 2.5-3 2.5"/><path d="M13 15h4"/>'
  },
  agents: {
    kind: 'redrawn',
    note: '旧版天线耳朵顶到 x=1/23 出血；收进 3..21，去掉耳朵，头身比例放缓',
    d: '<rect x="3.5" y="7" width="17" height="11.5" rx="3.5"/><path d="M12 3.5V7"/><circle cx="12" cy="3.5" r="1.2"/><path d="M9 11.5h.01M15 11.5h.01M9.5 15h5"/>'
  },
  panel: {
    kind: 'retuned',
    note: '分隔线从 15 挪到 15.5，左右比例 1:1.33 更像侧栏',
    d: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15.5 4v16"/>'
  },
  laptop: {
    kind: 'retuned',
    note: '机身和底座间距从 3 收到 2，底座 2..22',
    d: '<rect x="4" y="5.5" width="16" height="10.5" rx="1.5"/><path d="M2 18.5h20"/>'
  },
  server: {
    kind: 'retuned',
    note: '两个矩形统一 r2，指示灯靠 round cap 画点',
    d: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01"/>'
  },
  plug: {
    kind: 'retuned',
    note: '插头改闭合轮廓 + 单独出线，14px 下不易散',
    d: '<path d="M9 3.5v4M15 3.5v4"/><path d="M6.5 7.5h11v2.8a5.5 5.5 0 0 1-11 0Z"/><path d="M12 15.8v4.7"/>'
  },
  expand: {
    kind: 'retuned',
    note: '四角臂长统一 5，收进 4..20',
    d: '<path d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"/>'
  },
  collapse: {
    kind: 'retuned',
    note: '与 expand 同一套四角臂，方向相反',
    d: '<path d="M4 9h5V4M20 9h-5V4M4 15h5v5M20 15h-5v5"/>'
  },
  copy: {
    kind: 'redrawn',
    note: '旧版后页是断开的 L 形且 8..21 不对称；后页改成半包围，前页 r2.5',
    d: '<rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M15 6.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h.5"/>'
  },
  undo: {
    kind: 'retuned',
    note: '弧线从 a4 4 改成 4.5，箭头折角对齐 4 的倍数网格',
    d: '<path d="M4 9.5h11.5a4.5 4.5 0 0 1 0 9H9.5"/><path d="m8 5.5-4 4 4 4"/>'
  },
  edit: {
    kind: 'retuned',
    note: '笔身角度和 20 处的横线对齐，笔尖收到 3.5',
    d: '<path d="M12.5 20H21"/><path d="M16.4 3.6a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>'
  },
  compose: {
    kind: 'retuned',
    note: '纸面和笔的和 edit 同一套笔画，纸面开口在右上',
    d: '<path d="M12 3.5H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-7"/><path d="M18.4 2.6a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4Z"/>'
  },
  bulb: {
    kind: 'redrawn',
    note: '旧版灯座三条线在 11px 下叠成黑块；改成玻璃 + 一条底座',
    d: '<path d="M12 3a6.5 6.5 0 0 0-3.6 11.9c.7.5 1.1 1.4 1.1 2.2v.4h5v-.4c0-.8.4-1.7 1.1-2.2A6.5 6.5 0 0 0 12 3Z"/><path d="M9.5 20.5h5"/>'
  },
  chart: {
    kind: 'retuned',
    note: '折线收进坐标系，轴从 3.5 起，拐点落在 12px 网格',
    d: '<path d="M3.5 3.5v17h17"/><path d="m7 15 4-4.5 3.5 3L20 6"/>'
  },
  message: {
    kind: 'kept',
    note: '已在 3..21 内',
    d: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'
  },
  refresh: {
    kind: 'redrawn',
    note: '旧版两个箭头各占半圈，14px 下双箭头糊成环；改成单圈 + 一个箭头',
    d: '<path d="M20 12a8 8 0 1 1-2.4-5.7"/><path d="M20.4 3.9v4.5H16"/>'
  }
}