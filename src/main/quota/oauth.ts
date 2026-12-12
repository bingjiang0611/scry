import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { EnvHttpProxyAgent, fetch, type Response } from 'undici'
import type { QuotaResult, QuotaWindow } from '../../shared/agent-quota'
import type { QuotaContext } from './context'
import { quotaResult, record, usageWindow, windowLabel } from './windows'
import { qoderWindows } from './qoder'

const maxBytes = 512 * 1024

export async function readOptionalJson(path: string): Promise<Record<string, unknown>> {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!file) return {}
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid quota input')
    const buffer = Buffer.alloc(stat.size)
    const { bytesRead } = await file.read(buffer)
    if (bytesRead !== stat.size) throw new Error('Incomplete quota input')
    return record(JSON.parse(buffer.toString('utf8')))
  } finally {
    await file.close()
  }
}

const endpoints = {
  Codex: 'https://chatgpt.com/backend-api/wham/usage',
  'OpenCode Go': 'https://opencode.ai/inference/go/v1/usage',
  Qoder: 'https://openapi.qoder.sh/api/v2/quota/usage'
}

async function usage(backend: keyof typeof endpoints, token: string, { env, signal }: QuotaContext, accountId?: string) {
  const httpProxy = env.http_proxy || env.HTTP_PROXY
  const httpsProxy = env.https_proxy || env.HTTPS_PROXY
  const dispatcher = httpProxy || httpsProxy
    ? new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy: env.no_proxy ?? env.NO_PROXY })
    : undefined
  const options = {
    signal, dispatcher, redirect: 'error' as const, headers: {
      Accept: 'application/json', Authorization: 'Bearer ' + token,
      ...(accountId ? { 'ChatGPT-Account-Id': accountId } : {})
    }
  }
  try {
    return await readResponse(await fetch(endpoints[backend], options))
  } finally {
    await dispatcher?.destroy()
  }
}

async function readResponse(response: Response) {
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('Quota unavailable')
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxBytes) throw new Error('Quota response too large')
    chunks.push(chunk)
  }
  return record(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}

async function codexWindows(access: string, account: string, ctx: QuotaContext) {
  const data = await usage('Codex', access, ctx, account)
  if (data.account_id != null && data.account_id !== account) return []
  const limits = record(data.rate_limit)
  return ['primary_window', 'secondary_window'].flatMap((key, i) => {
    if (limits[key] == null) return []
    const { used_percent, limit_window_seconds, reset_at } = record(limits[key])
    const minutes = typeof limit_window_seconds === 'number' ? limit_window_seconds / 60 : undefined
    return [usageWindow('Codex · ' + windowLabel(minutes, i === 0 ? '主额度' : '次额度'), used_percent, reset_at)]
  })
}

async function goWindows(key: string, ctx: QuotaContext) {
  const data = record((await usage('OpenCode Go', key, ctx)).usage)
  return Object.entries({ rolling: '5 小时', weekly: '7 天', monthly: '每月' }).flatMap(([field, label]) => {
    if (data[field] == null) return []
    const { percent, resetsAt } = record(data[field])
    return [usageWindow('OpenCode Go · ' + label, percent, resetsAt)]
  })
}

async function piQoderWindows(token: string, uid: string, ctx: QuotaContext) {
  const data = await usage('Qoder', token, ctx)
  const owners = [data.user_id, data.userId].filter(id => id != null)
  if (!owners.length || !owners.every(id => (typeof id === 'string' || Number.isSafeInteger(id)) && String(id) === uid)) return []
  return qoderWindows(data).map(item => item && { ...item, label: 'Qoder · ' + item.label })
}

export async function connectedQuotas(ctx: QuotaContext, accounts: {
  openAI: unknown
  goKey: unknown
  piQoder?: unknown
  count: number
}): Promise<QuotaResult> {
  const { openAI, goKey, count } = accounts
  const { env } = ctx
  const { type, access, accountId } = record(openAI)
  const requests: Promise<(QuotaWindow | undefined)[]>[] = []
  if (type === 'oauth' && typeof access === 'string' && access && typeof accountId === 'string' && accountId &&
      !env.OPENAI_BASE_URL && !env.OPENAI_API_BASE && !env.CHATGPT_BASE_URL) {
    requests.push(codexWindows(access, accountId, ctx))
  }
  if (typeof goKey === 'string' && /^(?:oc_|sk-)[\w.-]+$/.test(goKey) && !env.OPENCODE_BASE_URL) {
    requests.push(goWindows(goKey, ctx))
  }
  const qoder = record(accounts.piQoder)
  if (qoder.type === 'oauth' && qoder.qoderAuthVersion === 1 &&
      typeof qoder.uid === 'string' && /^\S{1,512}$/.test(qoder.uid) &&
      typeof qoder.access === 'string' && /^\S{1,16384}$/.test(qoder.access) &&
      typeof qoder.expires === 'number' && Number.isSafeInteger(qoder.expires) && qoder.expires > Date.now()) {
    requests.push(piQoderWindows(qoder.access, qoder.uid, ctx))
  }
  if (!requests.length) {
    return { status: 'unavailable', reason: accounts.piQoder
      ? 'Pi 的 Qoder 登录信息不可用，请在 Pi 中重新登录'
      : '未找到可查询的 Codex 订阅或 OpenCode Go 登录信息' }
  }
  const results = await Promise.allSettled(requests)
  const windows = results.flatMap(result => result.status === 'fulfilled' && result.value.length ? result.value : [undefined])
  if (count > requests.length) windows.push(undefined)
  const result = quotaResult('已连接的订阅账号', windows)
  return result.status === 'unavailable'
    ? { status: 'unavailable', reason: '无法读取已连接账号的额度，请检查订阅和登录状态后重试' }
    : result
}
