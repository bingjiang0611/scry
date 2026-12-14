import type { QuotaResult, QuotaWindow } from '../../shared/agent-quota'

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function shortName(value: unknown): string | undefined {
  return typeof value === 'string' && /^[\p{L}\d ._+()-]{1,48}$/u.test(value) ? value.trim() || undefined : undefined
}

export function windowLabel(minutes: unknown, fallback: string): string {
  if (typeof minutes !== 'number' || !Number.isSafeInteger(minutes) || minutes <= 0) return fallback
  if (minutes % 1440 === 0) return minutes / 1440 + ' 天'
  if (minutes % 60 === 0) return minutes / 60 + ' 小时'
  return minutes + ' 分钟'
}

export function remainingWindow(label: string, percent: unknown, reset: unknown): QuotaWindow | undefined {
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) return
  const ms = typeof reset === 'number' ? reset * 1000 : typeof reset === 'string' ? Date.parse(reset) : NaN
  const resetAt = ms > 0 && Number.isFinite(new Date(ms).getTime()) ? ms : undefined
  return { label, remainingPercent: percent, resetAt }
}

export function usageWindow(label: string, used: unknown, reset: unknown): QuotaWindow | undefined {
  return typeof used === 'number' ? remainingWindow(label, 100 - used, reset) : undefined
}

export function quotaResult(source: string, values: (QuotaWindow | undefined)[], subscription?: unknown): QuotaResult {
  const windows = values.filter((item): item is QuotaWindow => item !== undefined)
  if (!windows.length) return { status: 'unavailable', reason: '当前账号未提供可用的订阅额度' }
  const name = shortName(subscription)
  const plan = name && name.charAt(0).toUpperCase() + name.slice(1)
  const snapshot = { source, plan, observedAt: Date.now(), windows }
  return windows.length < values.length
    ? { ...snapshot, status: 'partial', reason: '部分额度数据不可用' }
    : { ...snapshot, status: 'available' }
}
