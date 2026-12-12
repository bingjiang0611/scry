import { ProcessTransport, qodercliAuth, query } from '@qoder-ai/qoder-agent-sdk'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { QuotaResult, QuotaWindow } from '../../shared/agent-quota'
import { heldPrompt } from '../providers/qoder-launch'
import type { QuotaContext } from './context'
import { quotaResult, record } from './windows'

export function qoderWindows(input: unknown): (QuotaWindow | undefined)[] {
  const usage = record(input)
  const windows: (QuotaWindow | undefined)[] = []
  const dedicated = usage.dedicatedResourcePackages ?? usage.dedicated_resource_packages
  if (Array.isArray(dedicated) && dedicated.length) windows.push(undefined)
  for (const [label, raw] of [
    ['个人额度', usage.userQuota ?? usage.user_quota],
    ['加购包', usage.addOnQuota ?? usage.add_on_quota],
    ['组织资源包', usage.orgResourcePackage ?? usage.org_resource_package]
  ] as const) {
    if (raw == null) continue
    const bucket = record(raw)
    if (bucket.available === false) continue
    const total = bucket.total ?? bucket.cap
    const remaining = bucket.remaining ?? (typeof total === 'number' && typeof bucket.used === 'number' && bucket.used >= 0
      ? total - bucket.used : undefined)
    if (total === 0 && remaining === 0) continue
    if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 ||
      (total != null && (typeof total !== 'number' || !Number.isFinite(total) || remaining > total))) {
      windows.push(undefined)
      continue
    }
    const unit = bucket.unit == null || (typeof bucket.unit === 'string' && /^credits?$/i.test(bucket.unit)) ? 'credits' : '未知单位'
    windows.push({ label, remaining, unit, ...(total ? { total, remainingPercent: remaining / total * 100 } : {}) })
  }
  return windows
}

// Qoder CLI 1.1.91 exposes usage on the daemon connection, without opening a chat.
// Older CLI builds only support the session-scoped get_usage_info in SDK 1.0.17.
async function daemonQuota(transport: ProcessTransport, signal: AbortSignal): Promise<QuotaResult | undefined> {
  const close = () => transport.close()
  const messages = transport.readMessages()
  let initialized = false
  try {
    await transport.initialize()
    signal.addEventListener('abort', close, { once: true })
    signal.throwIfAborted()
    const send = async (type: 'daemon.initialize' | 'daemon.account_info' | 'daemon.get_usage_info') => {
      const request = type === 'daemon.initialize'
        ? { type, auth: qodercliAuth(), daemon_protocol_version: 2, sdk_version: '1.0.17', capabilities: ['multi_session_v2'] }
        : { type }
      transport.write(JSON.stringify({ type: 'control_request', request_id: type, request }))
      for (;;) {
        const { value, done } = await messages.next()
        if (done) throw new Error('Qoder CLI closed')
        if (value.type !== 'control_response' || value.response.request_id !== type) continue
        if (value.response.subtype === 'success') return record(value.response.response)
        if (type === 'daemon.account_info' && value.response.code !== 'AUTH_REQUIRED') return {}
        throw new Error('Qoder CLI rejected quota request')
      }
    }
    if ((await send('daemon.initialize')).daemon_protocol_version !== 2) return
    initialized = true
    const plan = record((await send('daemon.account_info')).account).subscriptionType
    const reply = await send('daemon.get_usage_info')
    if (reply.usage_error) throw new Error('Qoder quota unavailable')
    return quotaResult('Qoder CLI · daemon.get_usage_info', qoderWindows(reply.usage), plan)
  } catch (error) {
    if (initialized || signal.aborted) throw error
    return
  } finally {
    signal.removeEventListener('abort', close)
    close()
    await messages.return()
  }
}

export async function readQoderQuota(ctx: QuotaContext): Promise<QuotaResult> {
  if (!ctx.executable) return { status: 'unavailable', reason: '未找到 Qoder CLI。' }
  ctx.signal.throwIfAborted()
  const cwd = await mkdtemp(join(tmpdir(), 'scry-qoder-quota-'))
  const prompt = heldPrompt()
  const abortController = new AbortController()
  const cancel = () => abortController.abort()
  ctx.signal.addEventListener('abort', cancel, { once: true })
  let session: ReturnType<typeof query> | undefined
  try {
    const pathToQoderCLIExecutable = await realpath(ctx.executable)
    ctx.signal.throwIfAborted()
    const options = {
      auth: qodercliAuth(), cwd, env: ctx.env, pathToQoderCLIExecutable, abortController,
      persistSession: false, strictMcpConfig: true, mcpServers: {}, settingSources: [], closeGraceMs: 300
    }
    const current = await daemonQuota(new ProcessTransport({ ...options, extraArgs: { sdk: null } }), ctx.signal)
    if (current) return current
    ctx.signal.throwIfAborted()
    session = query({ prompt: prompt.stream, options })
    const init = await session.initializationResult()
    return quotaResult('Qoder SDK · getUsageInfo', qoderWindows(await session.getUsageInfo()), init.account?.subscriptionType)
  } catch {
    return { status: 'unavailable', reason: '无法读取 Qoder 额度，请检查 CLI 登录状态后重试。' }
  } finally {
    ctx.signal.removeEventListener('abort', cancel)
    prompt.release()
    await Promise.resolve(session?.close()).finally(() => rm(cwd, { recursive: true, force: true }))
  }
}
