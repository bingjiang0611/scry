import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import type { AgentQuota, QuotaResult } from '../../shared/agent-quota'
import type { ProviderId } from '../../shared/provider'
import { isExperimentalProviderEnabled } from '../../shared/experimental-providers'
import { resolveClaudeBin, resolveRuntimeCliBin, runtimeCliEnv, shellEnv, warmShellEnv } from '../claude-locate'
import type { PiAgentProfile } from '../pi-agent-profiles'
import { createCachedAsyncLoader } from '../provider-detection'
import { antigravityExecutable, buildAntigravityLaunchEnv } from '../providers/antigravity-launch'
import type { QuotaContext } from './context'
import { readAntigravityQuota } from './antigravity'
import { readClaudeQuota } from './claude'
import { readCodexQuota } from './codex'
import { readOpenCodeQuota } from './opencode'
import { readPiQuota } from './pi'
import { readQoderQuota } from './qoder'

type QuotaReader = (ctx: QuotaContext) => Promise<QuotaResult>
const readers = {
  antigravity: readAntigravityQuota,
  codex: readCodexQuota,
  claude: readClaudeQuota,
  qoder: readQoderQuota,
  opencode: readOpenCodeQuota,
  pi: readPiQuota
} satisfies Record<ProviderId, QuotaReader>

interface Dependencies {
  smoke: boolean
  disabled: (id: ProviderId) => boolean
  listPiProfiles: () => Promise<PiAgentProfile[]>
  withProviderOperation: <T>(id: ProviderId, operation: () => Promise<T>, profileId?: string) => Promise<T>
}

function executableFor(id: ProviderId, profile?: PiAgentProfile): string | undefined {
  switch (id) {
    case 'pi': return profile?.executable
    case 'claude': return resolveClaudeBin()
    case 'antigravity': return antigravityExecutable()
    default: return resolveRuntimeCliBin(id)
  }
}

function quotaEnvironment(providerId: ProviderId) {
  if (providerId === 'antigravity') return buildAntigravityLaunchEnv()
  const base = shellEnv()
  const env = runtimeCliEnv(base, { providerId })
  if (providerId === 'codex' && process.env.SCRY_CODEX_SOURCE_HOME?.trim()) {
    env.CODEX_HOME = process.env.SCRY_CODEX_SOURCE_HOME.trim()
  }
  // Pi and OpenCode read their own account files in process. A gateway override
  // must still veto direct requests even when filtered from child environments.
  if (providerId === 'pi' || providerId === 'opencode') {
    for (const key of ['OPENAI_BASE_URL', 'OPENAI_API_BASE', 'CHATGPT_BASE_URL', 'OPENCODE_BASE_URL']) {
      if (base[key]) env[key] = 'configured'
    }
  }
  return env
}

export function createQuotaQuery(deps: Dependencies) {
  async function read(providerId: ProviderId, reader: QuotaReader, profile?: PiAgentProfile): Promise<AgentQuota> {
    const identity = profile ? { providerId, agentProfileId: profile.id, profileName: profile.label } : { providerId }
    const unavailable = (reason: string): AgentQuota => ({ ...identity, status: 'unavailable', reason })
    try {
      return await deps.withProviderOperation(providerId, async () => {
        const signal = AbortSignal.timeout(10_000)
        try {
          const executable = executableFor(providerId, profile)
          if (!executable || !isAbsolute(executable)) return unavailable('未找到本机 CLI，请检查安装路径。')
          const env = quotaEnvironment(providerId)
          const result = await reader({ home: env.HOME || homedir(), env, executable, signal })
          if (result.status === 'unavailable') signal.throwIfAborted()
          return { ...identity, ...result }
        } catch {
          return unavailable(signal.aborted ? '读取额度超时，请重试。' : '无法读取额度，请检查登录状态后重试。')
        }
      }, profile?.id)
    } catch {
      return unavailable('正在认证，请在认证完成后重试。')
    }
  }

  async function group(providerId: ProviderId): Promise<AgentQuota[]> {
    if (deps.smoke) return [{ providerId, status: 'unavailable', reason: '测试环境不查询真实账号。' }]
    if (deps.disabled(providerId) || !isExperimentalProviderEnabled(providerId)) {
      return [{ providerId, status: 'unavailable', reason: '此 Agent 已停用。' }]
    }
    if (providerId !== 'pi') return [await read(providerId, readers[providerId])]
    try {
      const profiles = await deps.listPiProfiles()
      if (!profiles.length) return [{ providerId, status: 'unavailable', reason: '未找到 Pi 启动器，请检查安装路径。' }]
      // Profiles identify launchers. The Pi account namespace comes from PI_CODING_AGENT_DIR.
      let snapshot: Promise<QuotaResult> | undefined
      const readOnce: QuotaReader = ctx => snapshot ??= readers.pi(ctx)
      return await Promise.all(profiles.map(profile => read('pi', readOnce, profile)))
    } catch {
      return [{ providerId, status: 'unavailable', reason: '无法读取 Pi 配置，请重试。' }]
    }
  }

  const query = createCachedAsyncLoader(async () => {
    if (!deps.smoke) await warmShellEnv()
    const ids = Object.keys(readers) as ProviderId[]
    return (await Promise.all(ids.map(group))).flat()
  }, { ttlMs: 0 })
  return (...args: unknown[]) => {
    if (args.length) throw new Error('invalid_request')
    return query.load()
  }
}
