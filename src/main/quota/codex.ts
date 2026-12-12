import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { QuotaResult, QuotaWindow } from '../../shared/agent-quota'
import { CodexAppServerClient } from '../providers/codex-app-server'
import type { QuotaContext } from './context'
import { quotaResult, record, shortName, usageWindow, windowLabel } from './windows'

function codexQuota(reply: unknown): QuotaResult {
  const { rateLimits, rateLimitsByLimitId } = record(reply)
  const primary = record(rateLimits)
  const primaryKey = shortName(primary.limitId) ?? 'codex'
  const limits = { ...(rateLimits ? { [primaryKey]: rateLimits } : {}), ...record(rateLimitsByLimitId) }
  const windows: (QuotaWindow | undefined)[] = []
  for (const [key, entry] of Object.entries(limits).slice(0, 16)) {
    const group = record(entry)
    const name = key === 'codex' ? '' : (shortName(group.limitName) ?? shortName(key) ?? '其他') + ' · '
    for (const field of ['primary', 'secondary']) {
      if (group[field] == null) continue
      const { windowDurationMins, usedPercent, resetsAt } = record(group[field])
      windows.push(usageWindow(name + windowLabel(windowDurationMins, field === 'primary' ? '主额度' : '次额度'), usedPercent, resetsAt))
    }
  }
  return quotaResult('Codex app-server', windows, primary.planType ?? record(limits.codex).planType)
}

export async function readCodexQuota({ home, env, executable, signal }: QuotaContext): Promise<QuotaResult> {
  if (!executable) return { status: 'unavailable', reason: '未找到 Codex CLI' }
  const sourceHome = env.CODEX_HOME?.trim() || join(home, '.codex')
  if (!isAbsolute(sourceHome)) return { status: 'unavailable', reason: '无法确定 Codex 的配置目录' }
  signal.throwIfAborted()
  // Overriding mcp_servers does not clear merged TOML. Share only the login, never project config or hooks.
  const isolated = await mkdtemp(join(tmpdir(), 'scry-codex-quota-'))
  const client = new CodexAppServerClient({
    command: executable, cwd: isolated, env: { ...env, CODEX_HOME: isolated },
    args: ['app-server', '--disable', 'apps', '--disable', 'plugins', '--disable', 'external_migration']
  })
  const abort = () => { void client.shutdown() }
  try {
    await symlink(join(sourceHome, 'auth.json'), join(isolated, 'auth.json'), 'file')
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    return codexQuota(await client.request('account/rateLimits/read'))
  } catch {
    return { status: 'unavailable', reason: '无法读取 Codex 额度，请检查 ChatGPT 登录状态后重试' }
  } finally {
    signal.removeEventListener('abort', abort)
    await client.shutdown()
    await rm(isolated, { recursive: true, force: true })
  }
}
