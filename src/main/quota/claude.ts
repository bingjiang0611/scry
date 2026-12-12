import { query } from '@anthropic-ai/claude-agent-sdk'
import type { QuotaResult, QuotaWindow } from '../../shared/agent-quota'
import type { QuotaContext } from './context'
import { quotaResult, record, shortName, usageWindow } from './windows'

const limits = {
  five_hour: '5 小时', seven_day: '7 天', seven_day_opus: 'Opus · 7 天',
  seven_day_sonnet: 'Sonnet · 7 天', seven_day_oauth_apps: 'OAuth 应用 · 7 天'
}

function claudeQuota(reply: unknown): QuotaResult {
  const { rate_limits, rate_limits_available, subscription_type } = record(reply)
  if (rate_limits_available !== true) {
    return { status: 'unavailable', reason: '当前 Claude 账号或登录方式未提供订阅额度' }
  }
  const data = record(rate_limits)
  const windows: (QuotaWindow | undefined)[] = []
  for (const [field, label] of Object.entries(limits)) {
    if (data[field] == null) continue
    const value = record(data[field])
    windows.push(usageWindow(label, value.utilization, value.resets_at))
  }
  if (Array.isArray(data.model_scoped)) {
    for (const model of data.model_scoped.slice(0, 16)) {
      const { display_name, utilization, resets_at } = record(model)
      const name = shortName(display_name)
      if (name) windows.push(usageWindow(name + ' · 7 天', utilization, resets_at))
    }
  }
  const extra = record(data.extra_usage)
  if (extra.is_enabled === true && extra.utilization != null) {
    windows.push(usageWindow('额外用量 · 每月', extra.utilization, undefined))
  }
  return quotaResult('Claude Code /usage', windows, subscription_type)
}

export async function readClaudeQuota({ home, env, executable, signal }: QuotaContext): Promise<QuotaResult> {
  if (!executable) return { status: 'unavailable', reason: '未找到 Claude Code' }
  signal.throwIfAborted()
  // Keep the control channel open without ever yielding a user message to Claude.
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  const client = query({
    prompt: (async function* () { await held })(),
    options: {
      cwd: home, env, pathToClaudeCodeExecutable: executable, persistSession: false,
      strictMcpConfig: true, mcpServers: {}, tools: [], settingSources: ['user'], settings: { disableAllHooks: true }
    }
  })
  const abort = () => client.close()
  signal.addEventListener('abort', abort, { once: true })
  try {
    return claudeQuota(await client.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET())
  } catch {
    return { status: 'unavailable', reason: '无法读取 Claude 额度，请检查登录状态和 CLI 版本后重试' }
  } finally {
    signal.removeEventListener('abort', abort)
    release()
    client.close()
  }
}
