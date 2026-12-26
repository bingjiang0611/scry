import { createHash } from 'node:crypto'
import { existsSync, realpathSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { scanMcp, type ScanReport } from '../shared/mcpguard/index'
import type { ProviderId } from '../shared/provider'
import { resolveCommandOnPath } from './claude-locate'
import {
  minimalMcpEnv,
  providerMcpConfigPaths,
  proxyEnvValueContainsCredentials,
  resolveProviderMcpConfigs,
  type ResolvedMcpConfig
} from './mcp-config'
import {
  verifyMcpExecutableAsync,
  verifyMcpExecutableSync,
  type McpExecutableRunMemo,
  type McpExecutableVerification
} from './mcp-executable-fingerprint'

export type McpExecutionOperation = 'run' | 'live' | `test:${string}` | `auth:${string}`

export interface McpExecutionSnapshot {
  providerId: ProviderId
  cwd: string
  fingerprint: string
  settingSources: string
  executionEnv: NodeJS.ProcessEnv
  targets: ResolvedMcpConfig[]
  report: ScanReport
  errors: string[]
  warnings: string[]
  selectedTargetId?: string
  executionTargetIds?: string[]
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
    .join(',')}}`
}

const EXECUTION_SHAPING_ENV = new Set([
  'PATH', 'Path', 'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONHOME',
  'RUBYOPT', 'PERL5OPT', 'BASH_ENV', 'ENV', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'DOTNET_STARTUP_HOOKS', 'LUA_INIT'
])

const ENV_INTERPOLATION = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

interface RemoteCredentialEnvReferences {
  headerBindings: string[]
  bearerToken?: string
  invalid: string[]
}

export function remoteCredentialEnvReferences(config: Record<string, unknown>): RemoteCredentialEnvReferences {
  const headerBindings: string[] = []
  const invalid: string[] = []
  if (config.env_http_headers !== undefined) {
    if (!config.env_http_headers || typeof config.env_http_headers !== 'object' || Array.isArray(config.env_http_headers)) {
      invalid.push('env_http_headers')
    } else {
      for (const [header, variable] of Object.entries(config.env_http_headers as Record<string, unknown>)) {
        if (typeof variable !== 'string' || !ENV_NAME.test(variable)) invalid.push(`env_http_headers.${header}`)
        else headerBindings.push(`${header}→${variable}`)
      }
    }
  }
  const bearerToken = typeof config.bearer_token_env_var === 'string' && ENV_NAME.test(config.bearer_token_env_var)
    ? config.bearer_token_env_var
    : undefined
  if (config.bearer_token_env_var !== undefined && !bearerToken) invalid.push('bearer_token_env_var')
  return { headerBindings, bearerToken, invalid }
}

function interpolationReferences(value: unknown, path: string, result: string[]): void {
  if (typeof value === 'string') {
    const names = [...value.matchAll(ENV_INTERPOLATION)].map((match) => match[1])
    if (names.length > 0) result.push(`${path}: ${[...new Set(names)].join(', ')}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => interpolationReferences(item, `${path}[${index}]`, result))
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    interpolationReferences(item, `${path}.${key}`, result)
  }
}

interface PreparedExecutionTarget {
  target: ResolvedMcpConfig
  config: Record<string, unknown>
  absolute?: string
  immediate?: ResolvedMcpConfig
}

export function resolveMcpCommandPath(command: string, cwd: string, path: string | undefined): string | undefined {
  if (isAbsolute(command)) return command
  if (command.includes('/') || command.includes('\\')) return resolve(cwd, command)
  return resolveCommandOnPath(command, path ?? '')
}

function prepareExecutionTarget(
  target: ResolvedMcpConfig,
  cwd: string,
  inheritedEnv: NodeJS.ProcessEnv,
  errors: string[],
  executable: boolean,
  onResolveCommand: BuildMcpExecutionSnapshotArgs['onResolveCommand']
): PreparedExecutionTarget {
  const config = { ...target.config }
  if (!executable) return { target, config, immediate: { ...target, config } }
  const interpolations: string[] = []
  for (const key of ['command', 'args', 'env', 'url', 'headers'] as const) {
    interpolationReferences(config[key], key, interpolations)
  }
  if (interpolations.length > 0) {
    errors.push(
      `MCP server ${target.name} 使用不受支持的父进程环境插值（${interpolations.join('；')}）；请把值显式放入已审查的 config.env/headers 或安全存储`
    )
  }
  const credentialEnv = remoteCredentialEnvReferences(config)
  if (credentialEnv.invalid.length > 0) {
    errors.push(`MCP server ${target.name} 的凭据环境变量配置无效：${credentialEnv.invalid.join(', ')}`)
  }
  const configuredEnv = config.env && typeof config.env === 'object'
    ? config.env as Record<string, unknown>
    : {}
  const dangerousKeys = Object.keys(configuredEnv).filter((key) =>
    EXECUTION_SHAPING_ENV.has(key) || key.startsWith('DYLD_') || key.startsWith('LD_')
  )
  if (dangerousKeys.length > 0) {
    errors.push(`MCP server ${target.name} 使用可改变执行目标的 env：${dangerousKeys.join(', ')}`)
  }
  if (typeof config.command === 'string' && config.command.trim()) {
    const command = config.command.trim()
    const absolute = resolveMcpCommandPath(command, cwd, inheritedEnv.PATH)
    onResolveCommand?.(command, absolute)
    // executable 缺失/不可执行是可用性问题而非安全边界，保持 config.command 原值并标记 unverified。
    if (!absolute) {
      return {
        target,
        config,
        immediate: {
          ...target,
          config,
          executableIdentity: `unverified:${command}`,
          executableError: `executable 无法在登录 shell PATH 中解析：${command}`
        }
      }
    }
    return { target, config, absolute }
  }
  return { target, config, immediate: { ...target, config } }
}

function applyVerification(
  prepared: PreparedExecutionTarget,
  result: McpExecutableVerification,
  errors: string[]
): ResolvedMcpConfig {
  if (result.ok) {
    return {
      ...prepared.target,
      config: { ...prepared.config, command: result.fingerprint.canonical },
      executableDigest: result.fingerprint.digest,
      executableIdentity: result.fingerprint.identity
    }
  }
  if (result.fatalError) errors.push(result.fatalError)
  return {
    ...prepared.target,
    config: prepared.config,
    executableIdentity: result.identity,
    ...(result.executableError ? { executableError: result.executableError } : {})
  }
}

export interface BuildMcpExecutionSnapshotArgs {
  providerId?: ProviderId
  cwd?: string
  homeDir: string
  settingSources?: string
  env?: NodeJS.ProcessEnv
  selectedTargetId?: string
  /** Record the lookup before verification replaces the command with its canonical target. */
  onResolveCommand?: (command: string, path: string | undefined) => void
}

function prepareSnapshotContext(args: BuildMcpExecutionSnapshotArgs) {
  const providerId = args.providerId ?? 'claude'
  const errors: string[] = []
  const requestedCwd = args.cwd ?? process.cwd()
  let cwd = resolve(requestedCwd)
  try {
    cwd = realpathSync(cwd)
  } catch {
    errors.push(`MCP 工作目录不存在或不可解析：${requestedCwd}`)
  }
  const executionEnv = {
    ...minimalMcpEnv(args.env),
    ...(providerId === 'claude' ? { CLAUDE_CODE_MCP_ALLOWLIST_ENV: '1' } : {})
  }
  const preparedTargets = resolveProviderMcpConfigs(providerId, cwd, args.homeDir, args.env).map((target) =>
    prepareExecutionTarget(
      target,
      cwd,
      executionEnv,
      errors,
      target.enabled || target.targetId === args.selectedTargetId,
      args.onResolveCommand
    )
  )
  return { providerId, cwd, executionEnv, errors, preparedTargets }
}

function finalizeSnapshot(
  args: BuildMcpExecutionSnapshotArgs,
  providerId: ProviderId,
  cwd: string,
  executionEnv: NodeJS.ProcessEnv,
  errors: string[],
  targets: ResolvedMcpConfig[]
): McpExecutionSnapshot {
  const warnings = targets
    .filter((target) => target.executableError)
    .map((target) => `MCP server ${target.name} 的 ${target.executableError}；不拦截会话，连接结果由 Provider 自行报告`)
  const credentialProxyKeys = Object.entries(args.env ?? {})
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .filter(([key, value]) => proxyEnvValueContainsCredentials(key, value))
    .map(([key]) => key)
  const enabledRemoteTargets = targets.filter((target) => target.enabled && target.transport === 'http')
  if (credentialProxyKeys.length > 0 && enabledRemoteTargets.length > 0) {
    errors.push(
      `启用的远程 MCP（${enabledRemoteTargets.map((target) => target.name).join(', ')}）无法与含凭据代理环境隔离：${credentialProxyKeys.join(', ')}`
    )
  }
  const configPaths = providerMcpConfigPaths(providerId, cwd, args.homeDir, args.env)
    .filter((path) => existsSync(path))
  const report = scanMcp({ cwd, home: args.homeDir, configPaths })
  const reportIds = new Set(report.targets.map((target) => target.targetId))
  errors.push(...report.errors)
  for (const target of targets) {
    if (!reportIds.has(target.targetId)) errors.push(`MCP Guard 未识别配置目标 ${target.targetId}`)
  }
  const enabledNames = new Map<string, string[]>()
  for (const target of targets.filter((item) => item.enabled)) {
    const ids = enabledNames.get(target.name) ?? []
    ids.push(target.targetId)
    enabledNames.set(target.name, ids)
  }
  for (const [name, ids] of enabledNames) {
    if (ids.length > 1) errors.push(`MCP server ${name} 存在 ${ids.length} 个启用定义，执行优先级不唯一`)
  }
  const settingSources = args.settingSources?.trim() || `default:${providerId}:user,project,local`
  const canonical = {
    providerId,
    cwd,
    settingSources,
    executionEnv,
    targets: targets.map((target) => ({
      targetId: target.targetId,
      sourcePath: target.sourcePath,
      jsonPointer: target.jsonPointer,
      enabled: target.enabled,
      config: target.config,
      executableIdentity: target.executableIdentity,
      executableDigest: target.executableDigest
    }))
  }
  return {
    providerId,
    cwd,
    settingSources,
    executionEnv,
    targets,
    report,
    errors,
    warnings,
    ...(args.selectedTargetId ? { selectedTargetId: args.selectedTargetId } : {}),
    fingerprint: `sha256:${createHash('sha256').update(stableJson(canonical)).digest('hex')}`
  }
}

export function buildMcpExecutionSnapshot(args: BuildMcpExecutionSnapshotArgs): McpExecutionSnapshot {
  const { providerId, cwd, executionEnv, errors, preparedTargets } = prepareSnapshotContext(args)
  const memo: McpExecutableRunMemo = new Map()
  const targets = preparedTargets.map((p) =>
    p.immediate || !p.absolute
      ? p.immediate!
      : applyVerification(p, verifyMcpExecutableSync(p.target.name, p.absolute, memo), errors)
  )
  return finalizeSnapshot(args, providerId, cwd, executionEnv, errors, targets)
}

export async function buildMcpExecutionSnapshotAsync(
  args: BuildMcpExecutionSnapshotArgs
): Promise<McpExecutionSnapshot> {
  const { providerId, cwd, executionEnv, errors, preparedTargets } = prepareSnapshotContext(args)
  const memo: McpExecutableRunMemo = new Map()
  const targets: ResolvedMcpConfig[] = []
  for (const p of preparedTargets) {
    targets.push(
      p.immediate || !p.absolute
        ? p.immediate!
        : applyVerification(p, await verifyMcpExecutableAsync(p.target.name, p.absolute, memo), errors)
    )
  }
  return finalizeSnapshot(args, providerId, cwd, executionEnv, errors, targets)
}

export class McpExecutionTrust {
  private readonly grants = new Map<string, string[] | null>()

  private key(operation: McpExecutionOperation, snapshot: McpExecutionSnapshot): string {
    return `${operation}\0${snapshot.cwd}\0${snapshot.fingerprint}`
  }

  isGranted(operation: McpExecutionOperation, snapshot: McpExecutionSnapshot): boolean {
    return this.grants.has(this.key(operation, snapshot))
  }

  grantedTargetIds(operation: McpExecutionOperation, snapshot: McpExecutionSnapshot): string[] | undefined {
    const targetIds = this.grants.get(this.key(operation, snapshot))
    return targetIds ? [...targetIds] : undefined
  }

  grant(operation: McpExecutionOperation, snapshot: McpExecutionSnapshot, targetIds?: string[]): void {
    this.grants.set(this.key(operation, snapshot), targetIds ? [...new Set(targetIds)].sort() : null)
  }
}
