export const workspaceDependencyReasons = [
  'disabled', 'unsupported', 'not-installed', 'mismatch', 'unsafe', 'unavailable', 'unknown'
] as const

export type WorkspaceDependencyReason = typeof workspaceDependencyReasons[number]
export type WorkspaceDependencyResult =
  | { status: 'reused'; source: 'project' | 'cache'; files: number; bytes: number }
  | { status: 'skipped'; reason: WorkspaceDependencyReason }

export function parseWorkspaceDependencyResult(value: unknown): WorkspaceDependencyResult | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const data = value as Record<string, unknown>
  if (data.status === 'skipped') {
    const reason = workspaceDependencyReasons.find(item => item === data.reason)
    return reason ? { status: 'skipped', reason } : undefined
  }
  const { source, files, bytes } = data
  if (data.status !== 'reused' || (source !== 'project' && source !== 'cache') ||
      typeof files !== 'number' || !Number.isSafeInteger(files) || files <= 0 ||
      typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0) return undefined
  return { status: 'reused', source, files, bytes }
}

export interface WorkspaceDependencySettings {
  enabled: boolean
  cachedAt: number | null
  bytes: number | null
  preferenceUnavailable?: true
  cacheUnavailable?: true
}
