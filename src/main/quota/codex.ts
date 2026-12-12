import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { QuotaResult, QuotaWindow } from '../../shared/agent-quota'
import { CodexAppServerClient } from '../providers/codex-app-server'
import type { QuotaContext } from './context'
import { readOptionalJson } from './oauth'
import { quotaResult, record, remainingWindow, shortName, usageWindow, windowLabel } from './windows'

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
    const { limit, remainingPercent, resetsAt } = record(group.individualLimit)
    if (typeof limit === 'string' && /^\d+(?:\.\d+)?$/.test(limit) && Number.isFinite(Number(limit))) {
      windows.push(remainingWindow(name + '每月', remainingPercent, resetsAt))
    }
  }
  return quotaResult('Codex app-server', windows, primary.planType ?? record(limits.codex).planType)
}

export async function readCodexQuota({ home, env, executable, signal }: QuotaContext): Promise<QuotaResult> {
  if (!executable) return { status: 'unavailable', reason: '未找到 Codex CLI' }
  const sourceHome = env.CODEX_HOME?.trim() || join(home, '.codex')
  if (!isAbsolute(sourceHome)) return { status: 'unavailable', reason: '无法确定 Codex 的配置目录' }
  signal.throwIfAborted()
  // Do not let the probe refresh credentials or write through to the user's auth.json.
  const auth = await readOptionalJson(await realpath(join(sourceHome, 'auth.json')))
  const { access_token, account_id } = record(auth.tokens)
  if ((auth.auth_mode != null && auth.auth_mode !== 'chatgpt') ||
      typeof access_token !== 'string' || !access_token || typeof account_id !== 'string' || !account_id) {
    return { status: 'unavailable', reason: '请使用 ChatGPT 账号登录 Codex 后重试' }
  }
  const isolated = await mkdtemp(join(tmpdir(), 'scry-codex-quota-'))
  const client = new CodexAppServerClient({
    command: executable, cwd: isolated, env: { ...env, CODEX_HOME: isolated },
    args: ['app-server', '--disable', 'apps', '--disable', 'plugins', '--disable', 'external_migration']
  })
  const abort = () => { void client.shutdown() }
  try {
    signal.throwIfAborted()
    signal.addEventListener('abort', abort, { once: true })
    await client.request('account/login/start', {
      type: 'chatgptAuthTokens', accessToken: access_token, chatgptAccountId: account_id
    })
    signal.throwIfAborted()
    return codexQuota(await client.request('account/rateLimits/read'))
  } catch {
    return { status: 'unavailable', reason: '无法读取 Codex 额度，请检查 ChatGPT 登录状态后重试' }
  } finally {
    signal.removeEventListener('abort', abort)
    await client.shutdown()
    await rm(isolated, { recursive: true, force: true })
  }
}
