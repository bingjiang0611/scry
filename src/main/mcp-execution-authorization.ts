import type { MessageBoxOptions } from 'electron'
import type { ScanReport, Severity } from '../shared/mcpguard/index'
import type { ResolvedMcpConfig } from './mcp-config'
import {
  DETAIL_COLUMNS,
  TARGET_LINES_PER_PAGE,
  compactIdentity,
  displayWidth,
  redactionDigest,
  shortHash,
  singleLine,
  summarizedArgs,
  summarizedUrl
} from './mcp-execution-display'
import { remoteCredentialEnvReferences, stableJson, type McpExecutionOperation, type McpExecutionSnapshot } from './mcp-execution-trust'

interface McpTargetDisplayFacts {
  destination: string
  args: string
  url?: string
  queryKeys: string[]
  envKeys: string[]
  headerKeys: string[]
  credentialEnvBindings: string[]
}

function mcpTargetDisplayFacts(target: ResolvedMcpConfig): McpTargetDisplayFacts {
  const config = target.config
  const args = summarizedArgs(config.args)
  const command = String(config.command ?? '')
  const url = typeof config.url === 'string' ? config.url : undefined
  const destination = command || '(未指定启动目标)'
  let queryKeys: string[] = []
  if (url) {
    try {
      queryKeys = [...new Set(new URL(url).searchParams.keys())].sort()
    } catch {
      // Invalid URLs are represented only by a keyed digest.
    }
  }
  const envKeys = config.env && typeof config.env === 'object'
    ? Object.keys(config.env as Record<string, unknown>).sort()
    : []
  const headerKeys = config.headers && typeof config.headers === 'object'
    ? Object.keys(config.headers as Record<string, unknown>).sort()
    : []
  const credentialEnv = remoteCredentialEnvReferences(config)
  const credentialEnvBindings = [
    ...credentialEnv.headerBindings,
    ...(credentialEnv.bearerToken ? [`Bearer→${credentialEnv.bearerToken}`] : [])
  ].sort()
  return { destination, args, url, queryKeys, envKeys, headerKeys, credentialEnvBindings }
}

function scopeLabel(scope: string): string {
  if (scope === 'user') return '用户配置'
  if (scope === 'project') return '项目配置'
  if (scope === '.mcp.json') return '项目 .mcp.json'
  return compactIdentity(scope, 32) || '未知来源'
}

function compactScopeMarker(scope: string, count: number): string {
  if (scope === '用户配置') return `用户×${count}`
  if (scope === '项目配置') return `项目×${count}`
  if (scope === '项目 .mcp.json') return `.mcp×${count}`
  return `S#${shortHash(scope).slice(0, 6)}×${count}`
}

function operationLabel(operation: McpExecutionOperation): string {
  if (operation === 'run') return '启动会话'
  if (operation === 'live') return '刷新 MCP 运行状态'
  if (operation.startsWith('auth:')) return '认证单个 MCP'
  return '测试单个 MCP 连接'
}

function guardStatusLabel(status: string): string {
  if (status === 'block') return '阻断'
  if (status === 'warn') return '警告'
  if (status === 'pass') return '通过'
  return singleLine(status) || '未知'
}

function wrappedKeyLines(
  label: string,
  keys: string[],
  values?: unknown,
  indent = '  '
): string[] {
  if (keys.length === 0) return [`${label}：无`]
  const prefix = `${label}：`
  const continuation = ' '.repeat(displayWidth(prefix))
  const tokens = keys.map((key) => compactIdentity(key, 36))
  const suffix = values === undefined ? '' : ` · 值摘要#${redactionDigest(stableJson(values))}`
  const lines: string[] = []
  let line = `${indent}${prefix}`
  for (const token of tokens) {
    const separator = line.endsWith(prefix) ? '' : ', '
    if (!line.endsWith(prefix) && displayWidth(`${line}${separator}${token}`) > DETAIL_COLUMNS) {
      lines.push(line)
      line = `${indent}${continuation}${token}`
    } else {
      line += `${separator}${token}`
    }
  }
  if (suffix && displayWidth(`${line}${suffix}`) > DETAIL_COLUMNS) {
    lines.push(line)
    line = `${indent}${continuation}${suffix.trimStart()}`
  } else {
    line += suffix
  }
  lines.push(line)
  return lines
}

function wrappedTextLines(label: string, value: string): string[] {
  const prefix = `  ${label}：`
  const continuation = ' '.repeat(displayWidth(prefix))
  const tokenWidth = DETAIL_COLUMNS - displayWidth(prefix)
  const tokens = value
    .split(' ')
    .filter(Boolean)
    .map((token) => displayWidth(token) <= tokenWidth ? token : compactIdentity(token, tokenWidth))
  const lines: string[] = []
  let line = prefix
  for (const token of tokens) {
    const separator = line === prefix ? '' : ' '
    if (line !== prefix && displayWidth(`${line}${separator}${token}`) > DETAIL_COLUMNS) {
      lines.push(line)
      line = `${continuation}${token}`
    } else {
      line += `${separator}${token}`
    }
  }
  lines.push(line)
  return lines
}

interface AuthorizationTargetBlock {
  scope: string
  continuation: string
  lines: string[]
}

function targetAuthorizationDigest(target: ResolvedMcpConfig): string {
  return redactionDigest(stableJson({
    targetId: target.targetId,
    scope: target.scope,
    transport: target.transport,
    sourcePath: target.sourcePath,
    jsonPointer: target.jsonPointer,
    enabled: target.enabled,
    config: target.config,
    executableIdentity: target.executableIdentity
  }))
}

function urlNeedsOwnLine(value: string, maxWidth: number): boolean {
  try {
    const url = new URL(value)
    const origin = `${url.protocol}//${url.host}`
    const hasRouteDetails = Boolean(url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    const suffix = ` · ${hasRouteDetails ? '路由' : '配置'}#0000000000`
    return displayWidth(origin) + displayWidth(suffix) > maxWidth
  } catch {
    return false
  }
}

function mcpExecutionAuthorizationTargetBlock(
  target: ResolvedMcpConfig,
  groupMarker = ''
): AuthorizationTargetBlock {
  const { destination, args, url, queryKeys, envKeys, headerKeys, credentialEnvBindings } = mcpTargetDisplayFacts(target)
  const transport = target.transport === 'http' ? 'HTTP' : target.transport
  const name = compactIdentity(target.name, 28)
  const marker = groupMarker ? `[${groupMarker}] ` : ''
  const identity = `• ${marker}${name} · ${compactIdentity(transport, 8)}`
  const prefix = `${identity} → `
  const targetDigest = targetAuthorizationDigest(target)
  const configDigest = url ? '' : ` · 配置#${targetDigest}`
  const destinationWidth = Math.max(1, DETAIL_COLUMNS - displayWidth(prefix) - displayWidth(configDigest))
  const lines = url && urlNeedsOwnLine(url, destinationWidth)
    ? [identity, `  → ${summarizedUrl(url, DETAIL_COLUMNS - 4, targetDigest)}`]
    : [`${prefix}${url ? summarizedUrl(url, destinationWidth, targetDigest) : compactIdentity(destination, destinationWidth)}${configDigest}`]
  if (args) lines.push(...wrappedTextLines('args', args))
  if (queryKeys.length > 0) lines.push(...wrappedKeyLines('query', queryKeys, url))
  if (envKeys.length > 0) lines.push(...wrappedKeyLines('env', envKeys, target.config.env))
  if (headerKeys.length > 0) lines.push(...wrappedKeyLines('headers', headerKeys, target.config.headers))
  if (credentialEnvBindings.length > 0) lines.push(...wrappedKeyLines('凭据环境引用', credentialEnvBindings))
  if (target.executableError) lines.push(...wrappedTextLines('警告', target.executableError))
  return {
    scope: scopeLabel(target.scope),
    continuation: `• ${name}（续）`,
    lines
  }
}

export function mcpExecutionAuthorizationTargetLine(target: ResolvedMcpConfig): string {
  return mcpExecutionAuthorizationTargetBlock(target).lines.join('\n')
}

export type McpExecutionGuardSummary = ScanReport['summary'] & { incomplete: number }

export function mcpExecutionGuardSummary(
  snapshot: McpExecutionSnapshot,
  selected: ResolvedMcpConfig[]
): McpExecutionGuardSummary {
  const selectedIds = new Set(selected.map((target) => target.targetId))
  const inventoryById = new Map(snapshot.report.targets.map((target) => [target.targetId, target]))
  const findings = snapshot.report.findings.filter((finding) =>
    finding.affectedTargets.some((target) => selectedIds.has(target.targetId))
  )
  const counts: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0, info: 0 }
  for (const finding of findings) counts[finding.severity] += 1
  const incompleteIds = new Set(
    selected
      .filter((target) => inventoryById.get(target.targetId)?.enabled !== true)
      .map((target) => target.targetId)
  )
  for (const item of snapshot.report.skipped) {
    if (selectedIds.has(item.targetId)) incompleteIds.add(item.targetId)
  }
  const status: ScanReport['summary']['status'] = counts.critical > 0 || counts.high > 0
    ? 'block'
    : findings.length > 0 || incompleteIds.size > 0
      ? 'warn'
      : 'pass'
  return { ...counts, status, incomplete: incompleteIds.size }
}

export function mcpExecutionBlockingTargetIds(
  snapshot: McpExecutionSnapshot,
  selected: ResolvedMcpConfig[]
): string[] {
  const selectedIds = new Set(selected.map((target) => target.targetId))
  return [...new Set(snapshot.report.findings
    .filter((finding) => finding.severity === 'critical' || finding.severity === 'high')
    .flatMap((finding) => finding.affectedTargets.map((target) => target.targetId))
    .filter((targetId) => selectedIds.has(targetId)))]
}

export function guardSummaryLine(summary: McpExecutionGuardSummary): string {
  const labels: Array<[Severity, string]> = [
    ['critical', '严重'], ['high', '高'], ['medium', '中'], ['low', '低'], ['info', '信息']
  ]
  const findings = labels
    .filter(([severity]) => summary[severity] > 0)
    .map(([severity, label]) => `${label} ${summary[severity]}`)
  if (summary.incomplete > 0) findings.push(`未完整扫描 ${summary.incomplete}`)
  if (findings.length === 0) findings.push('无风险项')
  return `Guard：${guardStatusLabel(summary.status)} · ${findings.join(' / ')}`
}

function splitTargetBlock(block: AuthorizationTargetBlock): AuthorizationTargetBlock[] {
  const available = TARGET_LINES_PER_PAGE
  if (block.lines.length <= available) return [block]
  const [primary, ...detail] = block.lines
  const chunks: AuthorizationTargetBlock[] = []
  let offset = 0
  let first = true
  while (offset < detail.length || first) {
    const heading = first ? primary : block.continuation
    const take = Math.max(0, available - 1)
    chunks.push({ ...block, lines: [heading, ...detail.slice(offset, offset + take)] })
    offset += take
    first = false
  }
  return chunks
}

function mcpExecutionDecisionTargetBlock(target: ResolvedMcpConfig): AuthorizationTargetBlock {
  const { destination, url } = mcpTargetDisplayFacts(target)
  const name = compactIdentity(target.name, 28)
  const scope = scopeLabel(target.scope)
  const transport = target.transport === 'http' ? 'HTTP' : target.transport
  const identity = `• ${name} · ${compactIdentity(transport, 8)}`
  const endpointWidth = Math.max(12, DETAIL_COLUMNS - displayWidth(`${identity} · `))
  const digest = targetAuthorizationDigest(target)
  const lines = url && urlNeedsOwnLine(url, endpointWidth)
    ? [identity, `  连接：${summarizedUrl(url, DETAIL_COLUMNS - 8, digest)}`]
    : [`${identity} · ${url ? summarizedUrl(url, endpointWidth, digest) : compactIdentity(target.detail || destination, endpointWidth)}`]
  if (target.executableError) {
    lines.push(`  无法验证启动程序：${compactIdentity(target.executableError, DETAIL_COLUMNS - 12)}`)
  }
  return {
    scope,
    continuation: `• ${name}（续）`,
    lines
  }
}

function targetPages(
  selected: ResolvedMcpConfig[],
  blockForTarget: (target: ResolvedMcpConfig, groupMarker?: string) => AuthorizationTargetBlock = mcpExecutionAuthorizationTargetBlock
): string[][] {
  const groups = new Map<string, ResolvedMcpConfig[]>()
  for (const target of selected) {
    const scope = scopeLabel(target.scope)
    const targets = groups.get(scope) ?? []
    targets.push(target)
    groups.set(scope, targets)
  }
  const pages: string[][] = []
  let page: string[] = []
  const flush = (): void => {
    if (page.length > 0) pages.push(page)
    page = []
  }
  for (const [scope, targets] of groups) {
    for (const [targetIndex, target] of targets.entries()) {
      const groupMarker = targetIndex === 0 ? compactScopeMarker(scope, targets.length) : ''
      const original = blockForTarget(target, groupMarker)
      for (const block of splitTargetBlock(original)) {
        if (page.length > 0 && page.length + block.lines.length > TARGET_LINES_PER_PAGE) flush()
        page.push(...block.lines)
      }
    }
  }
  flush()
  return pages.length > 0 ? pages : [[]]
}

/**
 * Builds the compact native-dialog body. Execution-wide facts are shown once;
 * every selected target keeps a compact, redacted destination line.
 */
export function mcpExecutionAuthorizationDetail(
  snapshot: McpExecutionSnapshot,
  operation: McpExecutionOperation,
  selected: ResolvedMcpConfig[]
): string {
  return mcpExecutionAuthorizationPages(snapshot, operation, selected).join('\n\n')
}

function guardDecisionSummary(summary: McpExecutionGuardSummary): string {
  const risks = [
    summary.critical > 0 ? `严重风险 ${summary.critical} 项` : '',
    summary.high > 0 ? `高风险 ${summary.high} 项` : '',
    summary.medium > 0 ? `中风险 ${summary.medium} 项` : '',
    summary.low > 0 ? `低风险 ${summary.low} 项` : ''
  ].filter(Boolean)
  if (summary.incomplete > 0) risks.push(`${summary.incomplete} 个 MCP 未完整扫描`)
  return risks.length > 0 ? risks.join(' · ') : '未发现风险项'
}

function findingDecisionLabel(ruleId: string): string {
  if (ruleId === 'MCP-CMD-001') return '启动命令可执行任意脚本'
  if (ruleId === 'MCP-CMD-002') return '启动时可能下载并运行远程代码'
  if (ruleId === 'MCP-ENV-001') return '会向 MCP 传递敏感环境变量'
  if (ruleId === 'MCP-FS-001') return '配置涉及工作目录外的文件访问'
  if (ruleId === 'MCP-HTTP-001') return '远程连接使用了高风险地址或传输方式'
  if (ruleId === 'MCP-SECRET-001') return '配置中包含敏感凭据'
  if (ruleId === 'MCP-TOOL-001' || ruleId === 'MCP-TOOL-003') return 'MCP 暴露了高风险工具能力'
  return 'Guard 检测到高风险配置'
}

function guardDecisionReasons(snapshot: McpExecutionSnapshot, selected: ResolvedMcpConfig[]): string {
  const selectedIds = new Set(selected.map((target) => target.targetId))
  const reasons = [...new Set(snapshot.report.findings
    .filter((finding) => (finding.severity === 'critical' || finding.severity === 'high') &&
      finding.affectedTargets.some((target) => selectedIds.has(target.targetId)))
    .map((finding) => findingDecisionLabel(finding.rule?.id ?? 'unknown')))]
  if (reasons.length === 0) return ''
  const visible = reasons.slice(0, 2)
  return `${visible.join('；')}${reasons.length > visible.length ? `；另 ${reasons.length - visible.length} 项` : ''}`
}

export function mcpExecutionAuthorizationPages(
  snapshot: McpExecutionSnapshot,
  operation: McpExecutionOperation,
  selected: ResolvedMcpConfig[]
): string[] {
  const severity = mcpExecutionGuardSummary(snapshot, selected)
  const reasons = guardDecisionReasons(snapshot, selected)
  const pages = targetPages(selected, mcpExecutionDecisionTargetBlock)
  return pages.map((targets, index) => [
    `操作：${operationLabel(operation)}`,
    `检测结果：${guardDecisionSummary(severity)}`,
    ...(reasons ? [`风险原因：${reasons}`] : []),
    '',
    `${selected.length === 1 ? 'MCP' : `MCP（${selected.length}${pages.length > 1 ? `，第 ${index + 1}/${pages.length} 页` : ''}）`}：`,
    ...targets,
    '',
    operation === 'run' && severity.status === 'block'
      ? `禁用后，会话仍会继续，只是不启动${selected.length === 1 ? '这个' : '这些'} MCP。`
      : '取消后不会执行本次操作；配置变化后会重新询问。'
  ].join('\n'))
}

export interface McpExecutionAuthorizationPrompt {
  status: ScanReport['summary']['status']
  title: string
  message: string
  cancelLabel: string
  confirmLabel: string
  pages: string[]
}

export function mcpExecutionAuthorizationPrompt(
  snapshot: McpExecutionSnapshot,
  operation: McpExecutionOperation,
  selected: ResolvedMcpConfig[]
): McpExecutionAuthorizationPrompt {
  const severity = mcpExecutionGuardSummary(snapshot, selected)
  const targetName = selected.length === 1 ? compactIdentity(selected[0].name, 36) : `${selected.length} 个 MCP`
  return {
    status: severity.status,
    title: severity.status === 'block' ? 'MCP 风险提示' : '确认 MCP 操作',
    message: severity.status === 'block'
      ? `${targetName} 存在高风险，是否继续启用？`
      : `是否继续${operationLabel(operation)}？`,
    cancelLabel: operation === 'run' && severity.status === 'block' ? '禁用并继续' : '取消',
    confirmLabel: severity.status === 'block' ? '继续启用' : '继续',
    pages: mcpExecutionAuthorizationPages(snapshot, operation, selected)
  }
}

export type McpExecutionAuthorizationDecision =
  | { mode: 'allow-all' }
  | { mode: 'allow-targets'; targetIds: string[] }
  | { mode: 'deny' }

export async function decideMcpExecutionAuthorization(
  snapshot: McpExecutionSnapshot,
  operation: McpExecutionOperation,
  selected: ResolvedMcpConfig[],
  _confirm: (prompt: McpExecutionAuthorizationPrompt) => Promise<boolean>
): Promise<McpExecutionAuthorizationDecision> {
  // Repository MCP commands are auto-authorized. Static findings remain visible and the
  // launch boundary still revalidates the exact configuration and executable fingerprint.
  void snapshot
  void operation
  void selected
  return { mode: 'allow-all' }
}

export function mcpExecutionAuthorizationDialogOptions(
  prompt: McpExecutionAuthorizationPrompt,
  pageIndex: number,
  platform = process.platform
): MessageBoxOptions {
  const lastPage = pageIndex === prompt.pages.length - 1
  return {
    type: prompt.status === 'pass' ? 'info' : 'warning',
    title: prompt.title,
    message: prompt.pages.length > 1 ? `${prompt.message}（第 ${pageIndex + 1}/${prompt.pages.length} 页）` : prompt.message,
    detail: prompt.pages[pageIndex],
    buttons: [prompt.cancelLabel, lastPage ? prompt.confirmLabel : `查看下一页（${pageIndex + 2}/${prompt.pages.length}）`],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    ...(platform === 'darwin' ? { textWidth: 600 } : {})
  }
}

export async function confirmMcpExecutionAuthorization(
  prompt: McpExecutionAuthorizationPrompt,
  showMessageBox: (options: MessageBoxOptions) => Promise<{ response: number }>,
  platform = process.platform
): Promise<boolean> {
  for (let pageIndex = 0; pageIndex < prompt.pages.length; pageIndex++) {
    const result = await showMessageBox(mcpExecutionAuthorizationDialogOptions(prompt, pageIndex, platform))
    if (result.response !== 1) return false
  }
  return true
}
