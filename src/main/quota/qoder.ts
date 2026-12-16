import { qodercliAuth, type Daemon } from '@qoder-ai/qoder-agent-sdk'
import { startQoderDaemon } from '../providers/qoder-daemon'
import { realpath } from 'node:fs/promises'
import type { QuotaResult, QuotaWindow } from '../../shared/agent-quota'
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

export async function readQoderQuota(ctx: QuotaContext): Promise<QuotaResult> {
  if (!ctx.executable) return { status: 'unavailable', reason: '未找到 Qoder CLI。' }
  ctx.signal.throwIfAborted()
  let daemon: Daemon | undefined
  let stopOnAbort: (() => void) | undefined
  let abortRead: ((reason: unknown) => void) | undefined
  const aborted = new Promise<never>((_resolve, reject) => { abortRead = reject })
  try {
    // A daemon of its own: quota never opens a session, and stopping it cannot touch a
    // conversation's process.
    const pathToQoderCLIExecutable = await realpath(ctx.executable)
    ctx.signal.throwIfAborted()
    const starting = startQoderDaemon({
      auth: qodercliAuth(),
      pathToQoderCLIExecutable,
      env: ctx.env
    })
    // Cancellation stops this exclusive daemon and never aborts another reader. A cancel that
    // lands during the handshake has no handle yet, so the start is reaped when it resolves.
    stopOnAbort = () => {
      abortRead?.(ctx.signal.reason)
      if (!daemon) void starting.then((started) => started.stop()).catch(() => {})
    }
    ctx.signal.addEventListener('abort', stopOnAbort, { once: true })
    daemon = await Promise.race([starting, aborted])
    ctx.signal.throwIfAborted()
    const usage = record(await Promise.race([daemon.getUsageInfo(), aborted]) ?? {})
    let plan: unknown
    try {
      plan = (await Promise.race([daemon.accountInfo(), aborted])).subscriptionType
    } catch (error) {
      if (ctx.signal.aborted) throw error
      plan = undefined
    }
    if (usage.usage_error) throw new Error('Qoder quota unavailable')
    return quotaResult('Qoder CLI · daemon.getUsageInfo', qoderWindows(usage), plan)
  } catch {
    return { status: 'unavailable', reason: '无法读取 Qoder 额度，请检查 CLI 登录状态后重试。' }
  } finally {
    if (stopOnAbort) ctx.signal.removeEventListener('abort', stopOnAbort)
    await daemon?.stop().catch(() => {})
  }
}
