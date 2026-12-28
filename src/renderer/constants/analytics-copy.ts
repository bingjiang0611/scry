import type { QoderCreditEvidence } from '@shared/trace-usage'
import type { UsageAgentId } from '@shared/usage-identity'
import { uiProviderLabel } from './provider-copy'

export const ANALYTICS_COPY = {
  title: '分析',
  tabsLabel: '分析视图',
  tabs: { performance: 'LLM 性能', cost: '成本与用量' },
  tabsHint: '标签切换整页；时间范围和指标只切换同一份数据的视图。',
  agentFilter: 'Agent',
  allAgents: '全部',
  rangeLabel: '时间范围',
  performanceRanges: { 1: '1 小时', 24: '24 小时', 168: '7 天', 720: '30 天' },
  costRanges: { 1: '24 小时', 7: '7 天', 30: '30 天', 90: '90 天' },
  // 切换范围时旧数据仍在屏幕上，必须说清它属于哪个范围。
  staleRange: (next: string, shownFrom: string, shownTo: string): string => `正在读取${next}… 下方仍是 ${shownFrom} – ${shownTo} 的数据`,
  staleRangeFailed: (from: string, to: string) => `没能读取所选时段；仍显示 ${from} – ${to} 的记录。`,
  refreshFailed: '没能刷新用量账本；仍显示上次成功读取的记录。',
  readFailed: '没能读取用量账本',
  readFailedDetail: '这次读取失败不会改动账本。',
  loading: '正在读取本机用量账本…',
  creditsPending: '正在计算 Credit；当前只显示用量账本记录',
  unavailable: '用量分析暂不可用',
  databaseUnavailable: 'SQLite 尚未初始化，Scry 其他功能不受影响。',
  retry: '重试',
  emptyTitle: '这段时间没有在 Scry 里运行',
  emptyAction: '看 7 天',
  emptyRangeTitle: '所选时间范围没有样本',
  none: '',
  costBasis: '金额按 API 价格折算。',
  costTiles: { cost: '成本', average: '平均每轮', tokens: 'Token', turns: '轮次' },
  costTileSub: { cost: '按 API 价格折算', average: '已定价的轮次', tokens: '输入 + 输出', turns: (agents: number) => `${agents} 个 Agent` },
  dailyTitle: (metric: 'cost' | 'tokens'): string => metric === 'cost' ? '每日成本' : '每日 Token',
  metricLabel: '度量',
  metric: { cost: '成本', tokens: 'Token' },
  legendLabel: 'Agent 图例',
  agentTable: '按 Agent',
  columns: { identity: 'Agent · 模型 · 网关', turns: '轮次', tokens: 'Token', cost: '成本', share: '占比' },
  priceBasis: { api: 'API 价格', credits: 'Credits 折算', tokensOnly: '仅 Token', unpriced: '未定价' },
  costCoverage: (priced: number, turns: number): string => priced === turns ? '全部已定价' : `${priced} / ${turns} 轮已定价`,
  unpriced: '查不到这个模型的价格',
  costUsd: '成本（USD）',
  share: '占比',
  refresh: '刷新分析数据',
  totalEvidence: (evidence: string, turns: number) => `${evidence}；${turns.toLocaleString()} 轮；不代表实际账单。部分覆盖只表示已知下界。`,
  lowerBoundNote: (known: number, total: number) => `已知下界 · ${known}/${total} 条明细已上报`,
  tokenEvidence: (known: number, total: number): string => total === 0 ? '无用量明细' : `${known}/${total} 条明细有 Token`,
  creditSource: (source: QoderCreditEvidence['source'], agent?: UsageAgentId) => {
    if (source === 'qoder_recorded_usage') return '已记录 Credits'
    if (source === 'qoder_mixed_usage') return '多来源 Credits'
    if (source === 'qoder_native_transcript') return '原生 Credits'
    return agent === 'pi' || agent === 'rotom' ? `${uiProviderLabel(agent)} 请求计量 Credits` : '请求计量 Credits'
  },
  creditAmount: (value: number | null) => {
    if (value == null) return 'Credit 不可用'
    if (value > 0 && value < 0.01) return '<0.01 Credits'
    return `${value.toLocaleString('en-US', { maximumFractionDigits: 2 })} Credits`
  },
  chartInstructions: '聚焦图表后，可用左右方向键逐日查看数值，Home / End 跳到首尾，Esc 收起详情。没有记录的日子按 0 绘制。',
  providerEvidence: (cost: string, tokens: string, tokenEvidence: string) => `${cost}；${tokens} Token；${tokenEvidence}`
} as const
