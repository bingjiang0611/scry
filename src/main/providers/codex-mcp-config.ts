import { randomBytes } from 'node:crypto'
import { HISTORY_READER_SERVER, HISTORY_READER_TOOL, type HistoryReaderConnection } from '../conversation-history-reader'
import { authorizedMcpServers, isRemoteMcpConfig } from '../mcp-config'
import { codexStdioEnvFile, codexStdioLauncher, codexStdioLauncherEnv } from './codex-stdio-env'
import { writePrivateMcpEnvFiles } from './private-mcp-config'
import { record } from './codex-trace'
import type { McpSnapshot } from '../../shared/provider'
import type { ResolvedMcpConfig } from '../mcp-config'
import type { CodexMcpConfig } from './codex-mcp-config-types'
import type { AuthorizedMcpExecution } from './types'
import { ORCHESTRATION_SERVER_NAME } from './orchestration-injection'

/** The base endpoint's address and the credential that stands for one Provider session. */
export interface CodexOrchestrationEntry {
  url: string
  credential: string
}

export function tomlInline(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (Array.isArray(value)) return `[${value.map(tomlInline).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined && item !== null)
      .map(([key, item]) => `${JSON.stringify(key)}=${tomlInline(item)}`)
      .join(',')}}`
  }
  throw new Error('Codex MCP 配置包含不支持的 TOML 值')
}


/**
 * Static remote `headers` would sit on the app-server argv (`-c mcp_servers=...`),
 * which every local user can read through `ps`. Each string value instead goes into
 * the Codex process env under a per-client random name that `env_http_headers` names,
 * the same indirection the history-reader token uses (`bearer_token_env_var`).
 *
 * W32-B removed the two remaining inline routes. A header whose value is not a
 * string is refused instead of written to argv, because an arbitrary value there is
 * readable by every local user. A stdio server whose `env` cannot be reproduced
 * exactly through the private-file launcher (`codex-stdio-env.ts`: shell-managed
 * name, non-string value, NUL, `-` command) is refused for the same reason, rather
 * than falling back to the whole inline map. A header the config's own
 * `env_http_headers` also sets, compared case-insensitively, is left to that entry
 * (Codex applies it after static headers, so one map would make the winner arbitrary).
 */
export function codexMcpConfig(
  execution?: AuthorizedMcpExecution,
  historyReader?: HistoryReaderConnection,
  nonce = randomBytes(6).toString('hex').toUpperCase(),
  orchestration?: CodexOrchestrationEntry
): CodexMcpConfig {
  const servers: Record<string, Record<string, unknown>> = {}
  const env: Record<string, string> = {}
  const launched: Array<{ name: string; env: Record<string, string> }> = []
  // A server we cannot hand over safely is left out of this run with a readable reason; the
  // user's other servers and the run itself still work.
  const skipped: Array<{ name: string; reason: string }> = []
  for (const [name, config] of Object.entries(authorizedMcpServers(execution))) {
    if (!isRemoteMcpConfig(config)) {
      const launcherEnv = codexStdioLauncherEnv(config)
      if (!launcherEnv && config.env && typeof config.env === 'object' && Object.keys(config.env).length > 0) {
        skipped.push({ name, reason: 'stdio MCP 的 env 无法通过私有文件原样传给子进程，已跳过这个服务' })
        continue
      }
      if (launcherEnv) launched.push({ name, env: launcherEnv })
      servers[name] = {
        command: config.command,
        args: config.args,
        env: config.env,
        cwd: config.cwd,
        enabled: true,
        startup_timeout_sec: config.startup_timeout_sec,
        tool_timeout_sec: config.tool_timeout_sec
      }
      continue
    }
    const configuredEnvHeaders = config.env_http_headers && typeof config.env_http_headers === 'object'
      ? config.env_http_headers as Record<string, unknown>
      : undefined
    const overridden = new Set(Object.keys(configuredEnvHeaders ?? {}).map((header) => header.toLowerCase()))
    const fromEnv: Record<string, string> = {}
    for (const [header, value] of Object.entries(record(config.headers))) {
      if (overridden.has(header.toLowerCase())) continue
      if (typeof value !== 'string') {
        skipped.push({ name, reason: `header ${header} 不是字符串，已跳过这个服务` })
        break
      }
      const variable = `SCRY_MCP_HEADER_${nonce}_${Object.keys(env).length}`
      env[variable] = value
      fromEnv[header] = variable
    }
    if (skipped.some((item) => item.name === name)) continue
    const envHeaders = { ...configuredEnvHeaders, ...fromEnv }
    servers[name] = {
      url: config.url,
      bearer_token_env_var: config.bearer_token_env_var,
      env_http_headers: Object.keys(envHeaders).length > 0 ? envHeaders : undefined,
      enabled: true,
      startup_timeout_sec: config.startup_timeout_sec,
      tool_timeout_sec: config.tool_timeout_sec
    }
  }
  if (orchestration) {
    // Same indirection as the reader token: argv carries the variable name, the value stays in
    // the app-server env, so `ps` shows an endpoint but no credential.
    if (servers[ORCHESTRATION_SERVER_NAME]) throw new Error('仓库 MCP 名称与 App 会话工具服务冲突')
    servers[ORCHESTRATION_SERVER_NAME] = {
      url: orchestration.url,
      bearer_token_env_var: 'SCRY_MCP_TOKEN',
      enabled: true,
      startup_timeout_sec: 10,
      tool_timeout_sec: 35
    }
    env.SCRY_MCP_TOKEN = orchestration.credential
  }
  if (historyReader) {
    if (servers[HISTORY_READER_SERVER]) throw new Error('仓库 MCP 名称与 App 历史检索服务冲突')
    servers[HISTORY_READER_SERVER] = { url: historyReader.url, bearer_token_env_var: 'SCRY_HISTORY_READER_TOKEN',
      enabled: true, enabled_tools: [HISTORY_READER_TOOL], startup_timeout_sec: 10, tool_timeout_sec: 10 }
  }
  const files = writePrivateMcpEnvFiles(launched.map((item) => codexStdioEnvFile(item.env)))
  try {
    launched.forEach((item, index) => { servers[item.name] = codexStdioLauncher(servers[item.name], files!.paths[index]) })
    return {
      args: ['-c', `mcp_servers=${tomlInline(servers)}`],
      env,
      ...(files ? { dispose: files.dispose } : {}),
      ...(skipped.length > 0 ? { skipped } : {})
    }
  } catch (error) {
    files?.dispose()
    throw error
  }
}

export function codexMcpOAuthBlockReason(config: Record<string, unknown>): string | undefined {
  if (!isRemoteMcpConfig(config)) return 'stdio MCP 不支持 OAuth 重新认证'
  if (config.headers && typeof config.headers === 'object' && Object.keys(config.headers).length > 0) {
    return 'Codex 浏览器 OAuth 不会把静态 http_headers 传入认证子进程；请移除静态 Header 后使用 Provider 原生 OAuth'
  }
  if (
    (config.env_http_headers && typeof config.env_http_headers === 'object'
      && Object.keys(config.env_http_headers).length > 0)
    || config.bearer_token_env_var !== undefined
  ) {
    return 'Codex 浏览器 OAuth 不会把凭据环境变量传入认证子进程；请移除 env_http_headers / bearer_token_env_var 后使用 Provider 原生 OAuth'
  }
  return undefined
}


export const codexMcpOperations = (configured: ResolvedMcpConfig[]): NonNullable<McpSnapshot['operations']> => {
  const nameCounts = new Map<string, number>()
  for (const item of configured) {
    if (item.enabled) nameCounts.set(item.name, (nameCounts.get(item.name) ?? 0) + 1)
  }
  return {
    authenticate: configured.flatMap((item) =>
      item.enabled && nameCounts.get(item.name) === 1 && !codexMcpOAuthBlockReason(item.config) && item.targetId
        ? [item.targetId]
        : []
    )
  }
}

