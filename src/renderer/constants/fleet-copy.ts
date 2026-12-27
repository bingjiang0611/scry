import type {
  FleetMachineRejectionReason,
  FleetNotificationChannel,
  FleetNotificationKind,
  FleetNotificationPolicy,
  FleetNotificationSeverity,
  ScheduleOverlapPolicy,
  ScheduleRunStatus,
  ScheduleRunStopReason,
  ScheduleRunTrigger,
  FleetMachineSelectionReason
} from '@shared/fleet'

export type FleetLocale = 'zh' | 'en'
export type FleetIntervalUnit = 'minutes' | 'hours' | 'days' | 'weeks'

export interface FleetCopy {
  localeTag: string
  nav: {
    label: string
    unread: (count: number) => string
    badgeCap: string
  }
  common: {
    language: string
    languageZh: string
    languageEn: string
    refresh: string
    refreshing: string
    retry: string
    cancel: string
    save: string
    saving: string
    close: string
    loadMore: string
    loading: string
    back: string
    moveUp: string
    moveDown: string
  }
  page: {
    title: string
    subtitle: string
    tabsLabel: string
    tabs: { schedules: string; sessions: string; notifications: string }
    newSchedule: string
    unavailableTitle: string
    unavailableDetail: string
  }
  filters: {
    label: string
    all: string
    active: string
    paused: string
    completed: string
  }
  states: Record<'active' | 'paused' | 'completed', string>
  trigger: {
    label: string
    kinds: {
      once: string
      interval: string
      daily: string
      weekly: string
      monthly: string
      cron: string
    }
    hint: string
    onceAt: string
    intervalEvery: string
    intervalUnit: string
    intervalUnits: Record<FleetIntervalUnit, string>
    intervalAnchor: string
    anchorHint: string
    dailyTime: string
    weeklyDay: string
    weekdays: readonly string[]
    monthlyDay: string
    monthlyDayHint: string
    cronExpression: string
    cronPlaceholder: string
    cronHint: string
    timezone: string
    timezonePlaceholder: string
    timezoneHint: string
    localTimezone: (zone: string) => string
    preview: string
    previewEmpty: string
    previewUnavailable: string
    previewFailed: string
    duration: (value: number, unit: 'second' | 'minute' | 'hour' | 'day' | 'week') => string
    describe: {
      once: (time: string) => string
      interval: (duration: string, anchor: string) => string
      daily: (time: string, zone: string) => string
      weekly: (day: string, time: string, zone: string) => string
      monthly: (day: number, time: string, zone: string) => string
      cron: (expression: string, zone: string) => string
    }
  }
  workspace: {
    label: string
    kinds: { git_repo: string; machine_paths: string }
    repository: string
    repositoryPlaceholder: string
    branch: string
    branchPlaceholder: string
    paths: string
    pathsOptional: string
    machine: string
    machinePlaceholder: string
    path: string
    pathPlaceholder: string
    addPath: string
    removePath: (index: number) => string
    emptyPaths: string
    pathRow: (machine: string) => string
  }
  placement: {
    label: string
    modes: { auto: string; prefer: string; fixed: string }
    hints: { auto: string; prefer: string; fixed: string }
    machines: string
    machineOption: (name: string, id: string, availability: string) => string
    availability: Record<'available' | 'busy' | 'offline' | 'unauthorized' | 'unknown', string>
    machineId: string
    machineIdPlaceholder: string
    addMachine: string
    removeMachine: (id: string) => string
    noMachines: string
    machinesReadFailed: (reason: string) => string
    strict: string
    strictHint: string
  }
  models: {
    label: string
    preferred: string
    fallbacks: string
    provider: string
    model: string
    modelPlaceholder: string
    effort: string
    effortPlaceholder: string
    addFallback: string
    removeFallback: (index: number) => string
    fallback: (index: number) => string
    none: string
  }
  dependencies: {
    label: string
    hint: string
    empty: string
    unlisted: string
    idLabel: string
    option: (name: string) => string
  }
  overlap: {
    label: string
    options: Record<ScheduleOverlapPolicy, string>
    hints: Record<ScheduleOverlapPolicy, string>
  }
  notification: {
    label: string
    policy: string
    policies: Record<FleetNotificationPolicy, string>
    policyHints: Record<FleetNotificationPolicy, string>
    channels: string
    channelsLocked: string
    channelLabels: Record<FleetNotificationChannel, string>
  }
  list: {
    loading: string
    emptyTitle: string
    emptyDetail: string
    emptyFilteredTitle: string
    emptyFilteredDetail: string
    createFirst: string
    readFailedTitle: string
    readFailedDetail: (reason: string) => string
    count: (total: number, shown: number) => string
  }
  card: {
    actionsLabel: (name: string) => string
    runNow: string
    running: string
    pause: string
    resume: string
    edit: string
    duplicate: string
    delete: string
    history: string
    hideHistory: string
    nextRun: string
    nextRunNone: string
    updatedAt: (time: string) => string
    workspaceSummary: (value: string) => string
    placementSummary: (value: string) => string
    modelSummary: (value: string) => string
    strictOn: string
    strictOff: string
    dependenciesSummary: (count: number) => string
    prompt: string
    pauseDone: (name: string) => string
    resumeDone: (name: string) => string
    noUpcomingRun: (name: string) => string
    runResult: (name: string, status: string) => string
    runUnconfirmed: (name: string) => string
    duplicateDone: (name: string) => string
    actionFailed: (reason: string) => string
    stopFailed: (reason: string) => string
    deleteTitle: string
    deleteDetail: (name: string) => string
    deleteConfirm: string
    deleting: string
    deleteFailed: (reason: string) => string
    deleteDone: (name: string) => string
  }
  history: {
    title: string
    loading: string
    empty: string
    readFailed: (reason: string) => string
    retry: string
    total: (count: number) => string
    triggeredBy: (trigger: string) => string
    scheduledFor: (time: string) => string
    startedAt: (time: string) => string
    endedAt: (time: string) => string
    machine: (value: string) => string
    machineUnknown: string
    stopReason: (value: string) => string
    error: (value: string) => string
    model: (value: string) => string
    queuedFrom: (runId: string) => string
    dependencyRun: (runId: string) => string
    stop: string
    stopping: string
    stopReasonText: (value: string) => string
    stopRequested: string
    openSession: string
    loadMore: string
    loadingMore: string
    statuses: Record<ScheduleRunStatus, string>
    triggers: Record<ScheduleRunTrigger, string>
    stopReasons: Record<ScheduleRunStopReason, string>
    machineReasons: Record<FleetMachineSelectionReason, string>
  }
  editor: {
    createTitle: string
    editTitle: string
    closeLabel: string
    sections: {
      basics: string
      trigger: string
      workspace: string
      placement: string
      models: string
      dependencies: string
      overlap: string
      notification: string
    }
    name: string
    namePlaceholder: string
    prompt: string
    promptPlaceholder: string
    promptSize: (bytes: number, max: number) => string
    submitCreate: string
    submitEdit: string
    submitFailed: (reason: string) => string
    saved: string
    cancel: string
  }
  validation: {
    required: (field: string) => string
    tooLong: (field: string, max: number) => string
    invalid: (field: string) => string
    invalidNumber: (field: string) => string
    outOfRange: (field: string, min: number, max: number) => string
    minInterval: (seconds: number) => string
    bytesExceeded: (max: number) => string
    unknownTimezone: (value: string) => string
    cronFields: string
    onceFuture: string
    cronChars: string
    atLeastOne: (field: string) => string
    tooMany: (field: string, max: number) => string
    duplicates: (field: string) => string
    dependsOnSelf: string
    notificationChannels: string
    notificationChannelsForbidden: string
    noChanges: string
    pathMappingsRequired: string
    invalidPath: (index: number) => string
    machineMissing: string
    providerMissing: string
  }
  sessions: {
    title: string
    hint: string
    loading: string
    empty: string
    readFailedTitle: string
    readFailedDetail: (reason: string) => string
    count: (total: number, shown: number) => string
    loadMore: string
    loadingMore: string
    open: string
    viewAll: string
    groupLabel: string
    machine: (value: string) => string
    provider: (value: string) => string
    cwd: (value: string) => string
    activeRun: (value: string) => string
    pendingQuestions: (count: number) => string
    outcome: (value: string) => string
    untitled: string
    detail: {
      back: string
      title: string
      loading: string
      readFailed: (reason: string) => string
      empty: string
      loadOlder: string
      loadingOlder: string
      moreText: (remaining: number) => string
      truncated: string
      itemLabel: (seq: number, author: string) => string
      authors: { user: string; agent: string; system: string; unavailable: string }
      origins: { local: string; remote: string; system: string; agent: string }
      delivery: (value: string) => string
      outcome: (value: string) => string
      status: (value: string) => string
    }
  }
  notifications: {
    title: string
    hint: string
    filtersLabel: string
    filters: { all: string; unread: string }
    unreadCount: (count: number) => string
    totalCount: (count: number) => string
    markRead: string
    markingRead: string
    markAllRead: string
    markingAllRead: string
    markReadFailed: (reason: string) => string
    markAllReadFailed: (reason: string) => string
    openSchedule: string
    openSession: string
    readStateUnread: string
    readStateRead: string
    readDone: string
    allReadDone: (count: number) => string
    loadMore: string
    loadingMore: string
    loading: string
    emptyTitle: string
    emptyUnreadTitle: string
    emptyDetail: string
    readFailedTitle: string
    readFailedDetail: (reason: string) => string
    kind: Record<FleetNotificationKind, string>
    severity: Record<FleetNotificationSeverity, string>
    channels: Record<FleetNotificationChannel, string>
  }
  errors: {
    unavailable: string
    modelPermission: string
    requestFailed: (reason: string) => string
    unknown: string
    registerRejection: (reason: FleetMachineRejectionReason) => string
  }
  editorDefaults: {
    scheduleNamePrefix: string
    copySuffix: string
  }
}

const ZH: FleetCopy = {
  localeTag: 'zh-CN',
  nav: {
    label: '定时任务',
    unread: (count) => `${count} 条未读通知`,
    badgeCap: '99+'
  },
  common: {
    language: '界面语言',
    languageZh: '中文',
    languageEn: 'English',
    refresh: '刷新',
    refreshing: '正在刷新…',
    retry: '重试',
    cancel: '取消',
    save: '保存',
    saving: '正在保存…',
    close: '关闭',
    loadMore: '加载更多',
    loading: '正在读取…',
    back: '返回',
    moveUp: '上移',
    moveDown: '下移'
  },
  page: {
    title: '定时任务',
    subtitle: '按时间、工作区和机器策略运行会话',
    tabsLabel: '定时任务视图',
    tabs: { schedules: '定时任务', sessions: '定时会话', notifications: '通知中心' },
    newSchedule: '新建定时任务',
    unavailableTitle: '当前版本不支持定时任务',
    unavailableDetail: '更新 Scry 宿主后即可管理定时任务、定时会话和通知。'
  },
  filters: {
    label: '按状态筛选',
    all: '全部',
    active: '运行中',
    paused: '已暂停',
    completed: '已完成'
  },
  states: { active: '运行中', paused: '已暂停', completed: '已完成' },
  trigger: {
    label: '时间规则',
    kinds: {
      once: '单次',
      interval: '间隔',
      daily: '每天',
      weekly: '每周',
      monthly: '每月',
      cron: 'Cron'
    },
    hint: '选择常用规则，或直接填写 Cron 表达式',
    onceAt: '运行时间',
    intervalEvery: '间隔',
    intervalUnit: '单位',
    intervalUnits: { minutes: '分钟', hours: '小时', days: '天', weeks: '周' },
    intervalAnchor: '首次运行时间',
    anchorHint: '间隔从这里开始计算',
    dailyTime: '每天时间',
    weeklyDay: '星期',
    weekdays: ['周日', '周一', '周二', '周三', '周四', '周五', '周六'],
    monthlyDay: '每月日期',
    monthlyDayHint: '超出当月天数的月份会在最后一天运行',
    cronExpression: 'Cron 表达式',
    cronPlaceholder: '0 3 * * *',
    cronHint: '5 段表达式（分 时 日 月 周），支持范围、逗号、步长与三字母月份/星期，例如 0 3 * * MON-FRI',
    timezone: '时区（IANA）',
    timezonePlaceholder: 'Asia/Shanghai',
    timezoneHint: '使用 IANA 时区名称，例如 Asia/Shanghai 或 UTC',
    localTimezone: (zone) => `本机时区：${zone}`,
    preview: '接下来的运行时间',
    previewEmpty: '没有可预览的下一次运行',
    previewUnavailable: '修正时间规则后显示接下来的运行时间',
    previewFailed: '无法预览该表达式的下一次运行，请核对表达式与时区',
    duration: (value, unit) => `${value} ${({ second: '秒', minute: '分钟', hour: '小时', day: '天', week: '周' })[unit]}`,
    describe: {
      once: (time) => `单次 · ${time}`,
      interval: (duration, anchor) => `每 ${duration} · 从 ${anchor} 开始`,
      daily: (time, zone) => `每天 ${time}（${zone}）`,
      weekly: (day, time, zone) => `每周${day} ${time}（${zone}）`,
      monthly: (day, time, zone) => `每月 ${day} 日 ${time}（${zone}）`,
      cron: (expression, zone) => `Cron ${expression}（${zone}）`
    }
  },
  workspace: {
    label: '工作区',
    kinds: { git_repo: 'Git 仓库', machine_paths: '机器路径' },
    repository: '仓库',
    repositoryPlaceholder: 'github.com/acme/scry',
    branch: '分支（可选）',
    branchPlaceholder: 'main',
    paths: '机器路径映射',
    pathsOptional: '机器路径映射（可选）',
    machine: '机器',
    machinePlaceholder: '机器 ID',
    path: '路径',
    pathPlaceholder: '/Users/me/project',
    addPath: '添加路径映射',
    removePath: (index) => `移除第 ${index + 1} 条路径映射`,
    emptyPaths: '还没有路径映射',
    pathRow: (machine) => `机器 ${machine} 的路径`
  },
  placement: {
    label: '机器策略',
    modes: { auto: '自动', prefer: '优先', fixed: '固定' },
    hints: {
      auto: '按可用机器与工作区自动选择',
      prefer: '优先尝试列出的机器，不可用时回退到其他机器',
      fixed: '只在列出的机器上运行'
    },
    machines: '机器列表（按优先级）',
    machineOption: (name, id, availability) => `${name}（${id}）· ${availability}`,
    availability: { available: '可用', busy: '忙碌', offline: '离线', unauthorized: '未授权', unknown: '状态未知' },
    machineId: '机器 ID',
    machineIdPlaceholder: '例如 mac2',
    addMachine: '添加机器',
    removeMachine: (id) => `移除机器 ${id}`,
    noMachines: '尚未读取到机器，可手动填写机器 ID',
    machinesReadFailed: (reason) => `未能读取机器列表：${reason}`,
    strict: '严格防重',
    strictHint: '同一触发时间点只创建一次运行，跨重启和并发也不重复'
  },
  models: {
    label: '模型',
    preferred: '首选模型',
    fallbacks: '备用模型（按顺序尝试）',
    provider: 'Provider',
    model: '模型',
    modelPlaceholder: '模型 ID',
    effort: '推理强度（可选）',
    effortPlaceholder: '例如 high',
    addFallback: '添加备用模型',
    removeFallback: (index) => `移除备用模型 ${index + 1}`,
    fallback: (index) => `备用 ${index + 1}`,
    none: '没有备用模型'
  },
  dependencies: {
    label: '依赖串联',
    hint: '选中的计划成功后，才触发本计划',
    empty: '没有其他可依赖的计划',
    unlisted: '依赖的计划不在当前列表',
    idLabel: '计划 ID',
    option: (name) => `依赖「${name}」`
  },
  overlap: {
    label: '重叠策略',
    options: { skip: '跳过本次', queue_once: '排队一次' },
    hints: {
      skip: '上次运行尚未结束时跳过本次触发',
      queue_once: '上次运行尚未结束时排队一次，等待下次触发'
    }
  },
  notification: {
    label: '通知',
    policy: '通知时机',
    policies: { always: '总是', failure: '失败时', agent: 'Agent 请求时', never: '从不' },
    policyHints: {
      always: '每次运行都通知',
      failure: '仅失败或停止时通知',
      agent: '仅 Agent 主动通知时',
      never: '不发送通知，也不选择通道'
    },
    channels: '通知通道',
    channelsLocked: '选择「从不」时不发送到任何通道',
    channelLabels: { desktop: '桌面通知', iphone: 'iPhone', center: '通知中心' }
  },
  list: {
    loading: '正在读取定时任务…',
    emptyTitle: '还没有定时任务',
    emptyDetail: '创建定时任务后，Scry 会按时间规则在工作区所在机器上运行会话。',
    emptyFilteredTitle: '这个筛选下没有定时任务',
    emptyFilteredDetail: '切换到「全部」查看其他定时任务。',
    createFirst: '新建定时任务',
    readFailedTitle: '没能读取定时任务',
    readFailedDetail: (reason) => `读取失败：${reason}。请检查连接后重试。`,
    count: (total, shown) => `共 ${total} 个，已显示 ${shown} 个`
  },
  card: {
    actionsLabel: (name) => `定时任务操作：${name}`,
    runNow: '立即执行',
    running: '正在创建运行…',
    pause: '暂停',
    resume: '恢复',
    edit: '编辑',
    duplicate: '复制',
    delete: '删除',
    history: '运行历史',
    hideHistory: '收起历史',
    nextRun: '下次运行',
    nextRunNone: '没有安排下一次运行',
    updatedAt: (time) => `更新于 ${time}`,
    workspaceSummary: (value) => `工作区：${value}`,
    placementSummary: (value) => `机器：${value}`,
    modelSummary: (value) => `模型：${value}`,
    strictOn: '严格防重已开启',
    strictOff: '严格防重已关闭',
    dependenciesSummary: (count) => `依赖 ${count} 个计划`,
    prompt: '提示词',
    pauseDone: (name) => `已暂停「${name}」`,
    resumeDone: (name) => `已恢复「${name}」`,
    noUpcomingRun: (name) => `「${name}」已结束，没有下一次自动运行。仍可手动运行。`,
    runResult: (name, status) => `「${name}」手动运行 · ${status}`,
    runUnconfirmed: (name) => `无法确认「${name}」的执行结果。请先刷新运行历史，避免重复执行。`,
    duplicateDone: (name) => `已复制为「${name}」`,
    actionFailed: (reason) => `操作失败：${reason}`,
    stopFailed: (reason) => `无法确认是否已停止。请刷新运行历史。错误：${reason}`,
    deleteTitle: '删除定时任务',
    deleteDetail: (name) => `删除「${name}」后不再触发新运行，已创建的运行和会话记录会保留。`,
    deleteConfirm: '删除定时任务',
    deleting: '正在删除…',
    deleteFailed: (reason) => `删除失败：${reason}`,
    deleteDone: (name) => `已删除「${name}」`
  },
  history: {
    title: '运行历史',
    loading: '正在读取运行历史…',
    empty: '还没有运行记录',
    readFailed: (reason) => `运行历史读取失败：${reason}`,
    retry: '重试',
    total: (count) => `共 ${count} 次运行`,
    triggeredBy: (trigger) => `触发：${trigger}`,
    scheduledFor: (time) => `计划时间：${time}`,
    startedAt: (time) => `开始：${time}`,
    endedAt: (time) => `结束：${time}`,
    machine: (value) => `机器：${value}`,
    machineUnknown: '机器：未知',
    stopReason: (value) => `停止原因：${value}`,
    error: (value) => `错误：${value}`,
    model: (value) => `模型：${value}`,
    queuedFrom: (runId) => `排队自运行 ${runId}`,
    dependencyRun: (runId) => `依赖运行 ${runId}`,
    stop: '停止',
    stopping: '正在停止…',
    stopReasonText: (value) => `停止原因：${value}`,
    stopRequested: '已请求停止，尚未确认',
    openSession: '打开会话',
    loadMore: '加载更早的运行',
    loadingMore: '正在加载…',
    statuses: {
      pending: '排队中',
      starting: '启动中',
      running: '运行中',
      succeeded: '成功',
      failed: '失败',
      stopped: '已停止',
      skipped: '已跳过',
      unknown: '状态未知'
    },
    triggers: { scheduled: '定时', manual: '手动', dependency: '依赖' },
    stopReasons: {
      user: '用户停止',
      schedule_paused: '计划已暂停',
      schedule_deleted: '计划已删除',
      timeout: '超时',
      machine_unreachable: '机器不可达'
    },
    machineReasons: { auto: '自动选择', preferred: '优先机器', fallback: '备用机器', manual: '手动选择' }
  },
  editor: {
    createTitle: '新建定时任务',
    editTitle: '编辑定时任务',
    closeLabel: '关闭定时任务编辑',
    sections: {
      basics: '基本信息',
      trigger: '时间规则',
      workspace: '工作区',
      placement: '机器策略',
      models: '模型与备用',
      dependencies: '依赖串联',
      overlap: '重叠与防重',
      notification: '通知'
    },
    name: '名称',
    namePlaceholder: '例如：每晚代码审查',
    prompt: '提示词',
    promptPlaceholder: '描述定时任务要做的事…',
    promptSize: (bytes, max) => `${bytes} / ${max} 字节`,
    submitCreate: '创建定时任务',
    submitEdit: '保存更改',
    submitFailed: (reason) => `保存失败：${reason}`,
    saved: '已保存定时任务',
    cancel: '取消'
  },
  validation: {
    onceFuture: '请选择未来的运行时间。',
    required: (field) => `${field}不能为空`,
    tooLong: (field, max) => `${field}不能超过 ${max} 个字符`,
    invalid: (field) => `${field}格式无效`,
    invalidNumber: (field) => `${field}必须是有效数字`,
    outOfRange: (field, min, max) => `${field}必须在 ${min} 到 ${max} 之间`,
    minInterval: (seconds) => `间隔不能小于 ${seconds} 秒`,
    bytesExceeded: (max) => `提示词超过 ${max} 字节`,
    unknownTimezone: (value) => `未知时区：${value}，请填写 IANA 时区名称`,
    cronFields: 'Cron 表达式需要 5 段，以空格分隔',
    cronChars: 'Cron 表达式包含不支持的字符或格式',
    atLeastOne: (field) => `${field}至少选择一项`,
    tooMany: (field, max) => `${field}最多 ${max} 项`,
    duplicates: (field) => `${field}不能重复`,
    dependsOnSelf: '不能依赖当前定时任务',
    notificationChannels: '通知时机不是「从不」时，至少选择一个通知通道',
    notificationChannelsForbidden: '通知时机为「从不」时，不能选择通知通道',
    noChanges: '没有需要保存的更改',
    pathMappingsRequired: '至少添加一条机器路径映射',
    invalidPath: (index) => `第 ${index + 1} 条路径映射缺少机器或路径`,
    machineMissing: '至少选择一台机器',
    providerMissing: 'Provider 必须来自支持的列表'
  },
  sessions: {
    title: '定时会话',
    hint: '定时任务创建的会话单独列在这里，不混入普通项目会话列表',
    loading: '正在读取定时会话…',
    empty: '还没有定时会话',
    readFailedTitle: '没能读取定时会话',
    readFailedDetail: (reason) => `读取失败：${reason}。请检查连接后重试。`,
    count: (total, shown) => `共 ${total} 个会话，已显示 ${shown} 个`,
    loadMore: '加载更多会话',
    loadingMore: '正在加载…',
    open: '打开会话',
    viewAll: '查看全部',
    groupLabel: '侧栏定时会话分组',
    machine: (value) => `机器：${value}`,
    provider: (value) => `Provider：${value}`,
    cwd: (value) => `目录：${value}`,
    activeRun: (value) => `运行中：${value}`,
    pendingQuestions: (count) => `待回答 ${count} 个`,
    outcome: (value) => `上次结果：${value}`,
    untitled: '未命名会话',
    detail: {
      back: '返回定时会话',
      title: '会话内容',
      loading: '正在读取会话内容…',
      readFailed: (reason) => `会话内容读取失败：${reason}`,
      empty: '这个会话还没有记录',
      loadOlder: '加载更早的内容',
      loadingOlder: '正在加载…',
      moreText: (remaining) => `还有 ${remaining} 个字符未显示`,
      truncated: '内容已截断',
      itemLabel: (seq, author) => `#${seq} ${author}`,
      authors: { user: '用户', agent: 'Agent', system: '系统', unavailable: '不可用' },
      origins: { local: '本机', remote: '远端', system: '系统', agent: 'Agent' },
      delivery: (value) => `投递：${value}`,
      outcome: (value) => `结果：${value}`,
      status: (value) => `状态：${value}`
    }
  },
  notifications: {
    title: '通知中心',
    hint: '定时运行、Agent 和系统通知集中在这里',
    filtersLabel: '通知筛选',
    filters: { all: '全部', unread: '仅未读' },
    unreadCount: (count) => `${count} 条未读`,
    totalCount: (count) => `共 ${count} 条`,
    markRead: '标为已读',
    markingRead: '正在标记…',
    markAllRead: '全部标为已读',
    markingAllRead: '正在全部标记…',
    markReadFailed: (reason) => `标记已读失败：${reason}`,
    markAllReadFailed: (reason) => `全部标为已读失败：${reason}`,
    openSchedule: '查看定时任务',
    openSession: '打开会话',
    readStateUnread: '未读',
    readStateRead: '已读',
    readDone: '已标为已读',
    allReadDone: (count) => `已将 ${count} 条通知标为已读`,
    loadMore: '加载更多通知',
    loadingMore: '正在加载…',
    loading: '正在读取通知…',
    emptyTitle: '还没有通知',
    emptyUnreadTitle: '没有未读通知',
    emptyDetail: '定时运行或 Agent 发出通知后会出现在这里。',
    readFailedTitle: '没能读取通知',
    readFailedDetail: (reason) => `读取失败：${reason}。请检查连接后重试。`,
    kind: { schedule_run: '定时运行', agent: 'Agent', system: '系统' },
    severity: { info: '信息', success: '成功', failure: '失败', warning: '警告' },
    channels: { desktop: '桌面通知', iphone: 'iPhone', center: '通知中心' }
  },
  errors: {
    unavailable: '当前版本不支持定时任务：需要更新 Scry 宿主。',
    modelPermission: '这项计划的权限不支持所选模型。请更换首选模型或备用模型。',
    requestFailed: (reason) => `请求失败：${reason}`,
    unknown: '未知错误',
    registerRejection: (reason) => `机器拒绝：${reason}`
  },
  editorDefaults: {
    scheduleNamePrefix: '定时任务',
    copySuffix: '副本'
  }
}

const EN: FleetCopy = {
  localeTag: 'en-US',
  nav: {
    label: 'Schedules',
    unread: (count) => `${count} unread notification${count === 1 ? '' : 's'}`,
    badgeCap: '99+'
  },
  common: {
    language: 'Language',
    languageZh: '中文',
    languageEn: 'English',
    refresh: 'Refresh',
    refreshing: 'Refreshing…',
    retry: 'Retry',
    cancel: 'Cancel',
    save: 'Save',
    saving: 'Saving…',
    close: 'Close',
    loadMore: 'Load more',
    loading: 'Loading…',
    back: 'Back',
    moveUp: 'Move up',
    moveDown: 'Move down'
  },
  page: {
    title: 'Schedules',
    subtitle: 'Run sessions by time, workspace and machine policy',
    tabsLabel: 'Schedule views',
    tabs: { schedules: 'Schedules', sessions: 'Scheduled sessions', notifications: 'Notifications' },
    newSchedule: 'New schedule',
    unavailableTitle: 'Schedules are not available in this version',
    unavailableDetail: 'Update the Scry host to manage schedules, scheduled sessions and notifications.'
  },
  filters: {
    label: 'Filter by state',
    all: 'All',
    active: 'Active',
    paused: 'Paused',
    completed: 'Completed'
  },
  states: { active: 'Active', paused: 'Paused', completed: 'Completed' },
  trigger: {
    label: 'Schedule trigger',
    kinds: {
      once: 'Once',
      interval: 'Interval',
      daily: 'Daily',
      weekly: 'Weekly',
      monthly: 'Monthly',
      cron: 'Cron'
    },
    hint: 'Pick a common rule or enter a cron expression',
    onceAt: 'Run at',
    intervalEvery: 'Every',
    intervalUnit: 'Unit',
    intervalUnits: { minutes: 'minutes', hours: 'hours', days: 'days', weeks: 'weeks' },
    intervalAnchor: 'First run',
    anchorHint: 'The interval counts from this time',
    dailyTime: 'Time',
    weeklyDay: 'Weekday',
    weekdays: ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'],
    monthlyDay: 'Day of month',
    monthlyDayHint: 'Months without that day run on their last day',
    cronExpression: 'Cron expression',
    cronPlaceholder: '0 3 * * *',
    cronHint: '5 fields (minute hour day month weekday); supports ranges, lists, steps and three-letter month/weekday names, such as 0 3 * * MON-FRI',
    timezone: 'Time zone (IANA)',
    timezonePlaceholder: 'Asia/Shanghai',
    timezoneHint: 'Use an IANA time zone name, such as Asia/Shanghai or UTC',
    localTimezone: (zone) => `Local time zone: ${zone}`,
    preview: 'Next runs',
    previewEmpty: 'No upcoming run to preview',
    previewUnavailable: 'Fix the trigger above to preview the next runs',
    previewFailed: 'Could not preview this expression; check the expression and time zone',
    duration: (value, unit) => `${value} ${unit}${value === 1 ? '' : 's'}`,
    describe: {
      once: (time) => `Once · ${time}`,
      interval: (duration, anchor) => `Every ${duration} · starting ${anchor}`,
      daily: (time, zone) => `Daily at ${time} (${zone})`,
      weekly: (day, time, zone) => `Every ${day} at ${time} (${zone})`,
      monthly: (day, time, zone) => `Monthly on day ${day} at ${time} (${zone})`,
      cron: (expression, zone) => `Cron ${expression} (${zone})`
    }
  },
  workspace: {
    label: 'Workspace',
    kinds: { git_repo: 'Git repository', machine_paths: 'Machine paths' },
    repository: 'Repository',
    repositoryPlaceholder: 'github.com/acme/scry',
    branch: 'Branch (optional)',
    branchPlaceholder: 'main',
    paths: 'Machine path mapping',
    pathsOptional: 'Machine path mapping (optional)',
    machine: 'Machine',
    machinePlaceholder: 'Machine ID',
    path: 'Path',
    pathPlaceholder: '/Users/me/project',
    addPath: 'Add path mapping',
    removePath: (index) => `Remove path mapping ${index + 1}`,
    emptyPaths: 'No path mapping yet',
    pathRow: (machine) => `Path on machine ${machine}`
  },
  placement: {
    label: 'Machine policy',
    modes: { auto: 'Auto', prefer: 'Prefer', fixed: 'Fixed' },
    hints: {
      auto: 'Pick an available machine that has the workspace',
      prefer: 'Try the listed machines first, then fall back to others',
      fixed: 'Run only on the listed machines'
    },
    machines: 'Machines (in priority order)',
    machineOption: (name, id, availability) => `${name} (${id}) · ${availability}`,
    availability: { available: 'available', busy: 'busy', offline: 'offline', unauthorized: 'unauthorized', unknown: 'unknown' },
    machineId: 'Machine ID',
    machineIdPlaceholder: 'e.g. mac2',
    addMachine: 'Add machine',
    removeMachine: (id) => `Remove machine ${id}`,
    noMachines: 'No machines read yet; enter a machine ID manually',
    machinesReadFailed: (reason) => `Could not read machines: ${reason}`,
    strict: 'Strict dedupe',
    strictHint: 'Create one run per scheduled time, even across restarts and concurrency'
  },
  models: {
    label: 'Models',
    preferred: 'Preferred model',
    fallbacks: 'Fallback models (tried in order)',
    provider: 'Provider',
    model: 'Model',
    modelPlaceholder: 'Model ID',
    effort: 'Effort (optional)',
    effortPlaceholder: 'e.g. high',
    addFallback: 'Add fallback model',
    removeFallback: (index) => `Remove fallback model ${index + 1}`,
    fallback: (index) => `Fallback ${index + 1}`,
    none: 'No fallback models'
  },
  dependencies: {
    label: 'Dependencies',
    hint: 'This schedule runs after the selected schedules succeed',
    empty: 'No other schedule to depend on',
    unlisted: 'Dependency outside the current list',
    idLabel: 'Schedule ID',
    option: (name) => `Depend on “${name}”`
  },
  overlap: {
    label: 'Overlap policy',
    options: { skip: 'Skip this run', queue_once: 'Queue once' },
    hints: {
      skip: 'Skip the trigger while the previous run is still active',
      queue_once: 'Queue one run while the previous one is active'
    }
  },
  notification: {
    label: 'Notifications',
    policy: 'When to notify',
    policies: { always: 'Always', failure: 'On failure', agent: 'When the agent asks', never: 'Never' },
    policyHints: {
      always: 'Notify after every run',
      failure: 'Notify only on failure or stop',
      agent: 'Notify only when the agent asks',
      never: 'Send no notification and select no channel'
    },
    channels: 'Channels',
    channelsLocked: 'Channels are disabled when the policy is Never',
    channelLabels: { desktop: 'Desktop', iphone: 'iPhone', center: 'Notification center' }
  },
  list: {
    loading: 'Loading schedules…',
    emptyTitle: 'No schedules yet',
    emptyDetail: 'Create a schedule and Scry will run a session on a machine with the workspace at the chosen time.',
    emptyFilteredTitle: 'No schedules match this filter',
    emptyFilteredDetail: 'Switch to All to see the other schedules.',
    createFirst: 'New schedule',
    readFailedTitle: 'Could not read schedules',
    readFailedDetail: (reason) => `Read failed: ${reason}. Check the connection and retry.`,
    count: (total, shown) => `${total} total, ${shown} shown`
  },
  card: {
    actionsLabel: (name) => `Schedule actions: ${name}`,
    runNow: 'Run now',
    running: 'Creating run…',
    pause: 'Pause',
    resume: 'Resume',
    edit: 'Edit',
    duplicate: 'Duplicate',
    delete: 'Delete',
    history: 'Run history',
    hideHistory: 'Hide history',
    nextRun: 'Next run',
    nextRunNone: 'No upcoming run',
    updatedAt: (time) => `Updated ${time}`,
    workspaceSummary: (value) => `Workspace: ${value}`,
    placementSummary: (value) => `Machines: ${value}`,
    modelSummary: (value) => `Model: ${value}`,
    strictOn: 'Strict dedupe on',
    strictOff: 'Strict dedupe off',
    dependenciesSummary: (count) => `${count} dependenc${count === 1 ? 'y' : 'ies'}`,
    prompt: 'Prompt',
    pauseDone: (name) => `Paused “${name}”`,
    resumeDone: (name) => `Resumed “${name}”`,
    noUpcomingRun: (name) => `“${name}” has ended. No automatic runs remain. You can still run it manually.`,
    runResult: (name, status) => `Manual run for “${name}” · ${status}`,
    runUnconfirmed: (name) => `The result for “${name}” is unconfirmed. Refresh run history before running it again.`,
    duplicateDone: (name) => `Duplicated as “${name}”`,
    actionFailed: (reason) => `Action failed: ${reason}`,
    stopFailed: (reason) => `Could not confirm the stop. Refresh run history. Error: ${reason}`,
    deleteTitle: 'Delete schedule',
    deleteDetail: (name) => `Deleting “${name}” stops future triggers. Existing runs and session records stay available.`,
    deleteConfirm: 'Delete schedule',
    deleting: 'Deleting…',
    deleteFailed: (reason) => `Delete failed: ${reason}`,
    deleteDone: (name) => `Deleted “${name}”`
  },
  history: {
    title: 'Run history',
    loading: 'Loading run history…',
    empty: 'No runs yet',
    readFailed: (reason) => `Could not read run history: ${reason}`,
    retry: 'Retry',
    total: (count) => `${count} run${count === 1 ? '' : 's'}`,
    triggeredBy: (trigger) => `Triggered by: ${trigger}`,
    scheduledFor: (time) => `Scheduled for: ${time}`,
    startedAt: (time) => `Started: ${time}`,
    endedAt: (time) => `Ended: ${time}`,
    machine: (value) => `Machine: ${value}`,
    machineUnknown: 'Machine: unknown',
    stopReason: (value) => `Stop reason: ${value}`,
    error: (value) => `Error: ${value}`,
    model: (value) => `Model: ${value}`,
    queuedFrom: (runId) => `Queued from run ${runId}`,
    dependencyRun: (runId) => `Dependency run ${runId}`,
    stop: 'Stop',
    stopping: 'Stopping…',
    stopReasonText: (value) => `Stop reason: ${value}`,
    stopRequested: 'Stop requested, awaiting confirmation',
    openSession: 'Open session',
    loadMore: 'Load older runs',
    loadingMore: 'Loading…',
    statuses: {
      pending: 'Queued',
      starting: 'Starting',
      running: 'Running',
      succeeded: 'Succeeded',
      failed: 'Failed',
      stopped: 'Stopped',
      skipped: 'Skipped',
      unknown: 'Unknown status'
    },
    triggers: { scheduled: 'Scheduled', manual: 'Manual', dependency: 'Dependency' },
    stopReasons: {
      user: 'Stopped by user',
      schedule_paused: 'Schedule paused',
      schedule_deleted: 'Schedule deleted',
      timeout: 'Timed out',
      machine_unreachable: 'Machine unreachable'
    },
    machineReasons: { auto: 'Auto', preferred: 'Preferred machine', fallback: 'Fallback machine', manual: 'Manual' }
  },
  editor: {
    createTitle: 'New schedule',
    editTitle: 'Edit schedule',
    closeLabel: 'Close schedule editor',
    sections: {
      basics: 'Basics',
      trigger: 'Trigger',
      workspace: 'Workspace',
      placement: 'Machine policy',
      models: 'Models and fallbacks',
      dependencies: 'Dependencies',
      overlap: 'Overlap and dedupe',
      notification: 'Notifications'
    },
    name: 'Name',
    namePlaceholder: 'e.g. Nightly code review',
    prompt: 'Prompt',
    promptPlaceholder: 'Describe what the scheduled task should do…',
    promptSize: (bytes, max) => `${bytes} / ${max} bytes`,
    submitCreate: 'Create schedule',
    submitEdit: 'Save changes',
    submitFailed: (reason) => `Save failed: ${reason}`,
    saved: 'Schedule saved',
    cancel: 'Cancel'
  },
  validation: {
    onceFuture: 'Choose a run time in the future.',
    required: (field) => `${field} is required`,
    tooLong: (field, max) => `${field} must be at most ${max} characters`,
    invalid: (field) => `${field} is not valid`,
    invalidNumber: (field) => `${field} must be a valid number`,
    outOfRange: (field, min, max) => `${field} must be between ${min} and ${max}`,
    minInterval: (seconds) => `The interval must be at least ${seconds} second${seconds === 1 ? '' : 's'}`,
    bytesExceeded: (max) => `Prompt exceeds ${max} bytes`,
    unknownTimezone: (value) => `Unknown time zone: ${value}. Enter an IANA time zone name`,
    cronFields: 'A cron expression needs 5 space-separated fields',
    cronChars: 'The cron expression contains unsupported characters or syntax',
    atLeastOne: (field) => `Select at least one ${field}`,
    tooMany: (field, max) => `${field} allows at most ${max} entries`,
    duplicates: (field) => `${field} must not contain duplicates`,
    dependsOnSelf: 'A schedule cannot depend on itself',
    notificationChannels: 'Select at least one channel unless the policy is Never',
    notificationChannelsForbidden: 'No channel may be selected when the policy is Never',
    noChanges: 'There are no changes to save',
    pathMappingsRequired: 'Add at least one machine path mapping',
    invalidPath: (index) => `Path mapping ${index + 1} is missing a machine or a path`,
    machineMissing: 'Select at least one machine',
    providerMissing: 'Provider must come from the supported list'
  },
  sessions: {
    title: 'Scheduled sessions',
    hint: 'Sessions created by schedules are listed here instead of the regular project session list',
    loading: 'Loading scheduled sessions…',
    empty: 'No scheduled sessions yet',
    readFailedTitle: 'Could not read scheduled sessions',
    readFailedDetail: (reason) => `Read failed: ${reason}. Check the connection and retry.`,
    count: (total, shown) => `${total} total, ${shown} shown`,
    loadMore: 'Load more sessions',
    loadingMore: 'Loading…',
    open: 'Open session',
    viewAll: 'View all',
    groupLabel: 'Scheduled sessions group in sidebar',
    machine: (value) => `Machine: ${value}`,
    provider: (value) => `Provider: ${value}`,
    cwd: (value) => `Directory: ${value}`,
    activeRun: (value) => `Active run: ${value}`,
    pendingQuestions: (count) => `${count} pending question${count === 1 ? '' : 's'}`,
    outcome: (value) => `Last outcome: ${value}`,
    untitled: 'Untitled session',
    detail: {
      back: 'Back to scheduled sessions',
      title: 'Session content',
      loading: 'Loading session…',
      readFailed: (reason) => `Could not read the session: ${reason}`,
      empty: 'This session has no recorded items yet',
      loadOlder: 'Load older items',
      loadingOlder: 'Loading…',
      moreText: (remaining) => `${remaining} more characters not shown`,
      truncated: 'Content truncated',
      itemLabel: (seq, author) => `#${seq} ${author}`,
      authors: { user: 'User', agent: 'Agent', system: 'System', unavailable: 'Unavailable' },
      origins: { local: 'Local', remote: 'Remote', system: 'System', agent: 'Agent' },
      delivery: (value) => `Delivery: ${value}`,
      outcome: (value) => `Outcome: ${value}`,
      status: (value) => `Status: ${value}`
    }
  },
  notifications: {
    title: 'Notification center',
    hint: 'Schedule runs, agent messages and system notices are collected here',
    filtersLabel: 'Notification filter',
    filters: { all: 'All', unread: 'Unread only' },
    unreadCount: (count) => `${count} unread`,
    totalCount: (count) => `${count} total`,
    markRead: 'Mark as read',
    markingRead: 'Marking…',
    markAllRead: 'Mark all as read',
    markingAllRead: 'Marking all…',
    markReadFailed: (reason) => `Could not mark as read: ${reason}`,
    markAllReadFailed: (reason) => `Could not mark all as read: ${reason}`,
    openSchedule: 'View schedule',
    openSession: 'Open session',
    readStateUnread: 'Unread',
    readStateRead: 'Read',
    readDone: 'Marked as read',
    allReadDone: (count) => `Marked ${count} notification${count === 1 ? '' : 's'} as read`,
    loadMore: 'Load more notifications',
    loadingMore: 'Loading…',
    loading: 'Loading notifications…',
    emptyTitle: 'No notifications yet',
    emptyUnreadTitle: 'No unread notifications',
    emptyDetail: 'Schedule runs or agent notifications will appear here.',
    readFailedTitle: 'Could not read notifications',
    readFailedDetail: (reason) => `Read failed: ${reason}. Check the connection and retry.`,
    kind: { schedule_run: 'Schedule run', agent: 'Agent', system: 'System' },
    severity: { info: 'Info', success: 'Success', failure: 'Failure', warning: 'Warning' },
    channels: { desktop: 'Desktop', iphone: 'iPhone', center: 'Notification center' }
  },
  errors: {
    unavailable: 'Schedules are not available in this version. Update the Scry host first.',
    modelPermission: 'This schedule cannot run the selected models with its current permissions. Change the preferred or fallback model.',
    requestFailed: (reason) => `Request failed: ${reason}`,
    unknown: 'Unknown error',
    registerRejection: (reason) => `Machine rejected: ${reason}`
  },
  editorDefaults: {
    scheduleNamePrefix: 'Scheduled task',
    copySuffix: 'copy'
  }
}

export const FLEET_COPY: Record<FleetLocale, FleetCopy> = { zh: ZH, en: EN }

export function pickFleetCopy(locale: FleetLocale): FleetCopy {
  return FLEET_COPY[locale]
}

export function fleetLocales(): readonly FleetLocale[] {
  return ['zh', 'en']
}
