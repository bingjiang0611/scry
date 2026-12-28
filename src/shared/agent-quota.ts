import type { ProviderId } from './provider.js'

export type QuotaProviderId = Exclude<ProviderId, 'pi' | 'rotom'>
export const QUOTA_PROVIDER_IDS = ['claude', 'codex', 'qoder', 'opencode', 'antigravity'] as const satisfies readonly QuotaProviderId[]

export type QuotaWindow = {
  label: string
  resetAt?: number
} & (
  | { remainingPercent: number; remaining?: never; total?: never; unit?: never }
  | { remaining: number; total?: number; unit: string; remainingPercent?: number }
)

export type QuotaResult =
  | { status: 'available' | 'partial'; source: string; observedAt: number; plan?: string; windows: QuotaWindow[]; reason?: string }
  | { status: 'unavailable'; reason: string }

export type AgentQuota = QuotaResult & { providerId: QuotaProviderId }
