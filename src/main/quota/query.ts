import { homedir } from 'node:os'
import { isAbsolute } from 'node:path'
import type { AgentQuota, QuotaResult } from '../../shared/agent-quota'
import type { ProviderId } from '../../shared/provider'
import { isExperimentalProviderEnabled } from '../../shared/experimental-providers'
import { resolveClaudeBin, resolveRuntimeCliBin, runtimeCliEnv, shellEnv, warmShellEnv } from '../claude-locate'
import type { PiAgentProfile } from '../pi-agent-profiles'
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
  async function read(providerId: ProviderId): Promise<AgentQuota> {
    const unavailable = (reason: string): AgentQuota => ({ providerId, status: 'unavailable', reason })
    if (deps.smoke) return unavailable('测试环境不查询真实账号。')
    if (deps.disabled(providerId) || !isExperimentalProviderEnabled(providerId)) {
      return unavailable('此 Agent 已停用。')
    }
    let profiles: PiAgentProfile[] = []
    if (providerId === 'pi') {
      try {
        profiles = await deps.listPiProfiles()
      } catch {
        return unavailable('无法读取 Pi 配置，请重试。')
      }
      if (!profiles.length) return unavailable('未找到 Pi 启动器，请检查安装路径。')
    }
    const probe = async (): Promise<AgentQuota> => {
      const signal = AbortSignal.timeout(10_000)
      try {
        const executable = executableFor(providerId, profiles[0])
        if (!executable || !isAbsolute(executable)) return unavailable('未找到本机 CLI，请检查安装路径。')
        const env = quotaEnvironment(providerId)
        const result = await readers[providerId]({ home: env.HOME || homedir(), env, executable, signal })
        if (result.status === 'unavailable') signal.throwIfAborted()
        return { providerId, ...result }
      } catch {
        return unavailable(signal.aborted ? '读取额度超时，请重试。' : '无法读取额度，请检查登录状态后重试。')
      }
    }
    try {
      if (providerId !== 'pi') return await deps.withProviderOperation(providerId, probe)
      // A launcher can override its account directory. Read the host namespace once,
      // without attributing it to a launcher or racing any launcher's authentication.
      const guarded = profiles.reduceRight((next, profile) =>
        () => deps.withProviderOperation('pi', next, profile.id), probe)
      return await guarded()
    } catch {
      return unavailable('正在认证，请在认证完成后重试。')
    }
  }

  const inFlight = new Map<ProviderId, Promise<AgentQuota>>()

  function load(providerId: ProviderId): Promise<AgentQuota> {
    const pending = inFlight.get(providerId)
    if (pending) return pending
    const request = read(providerId).finally(() => {
      if (inFlight.get(providerId) === request) inFlight.delete(providerId)
    })
    inFlight.set(providerId, request)
    return request
  }

  return async (...args: unknown[]): Promise<AgentQuota[]> => {
    if (args.length > 1) throw new Error('invalid_request')
    const requested = args[0]
    if (requested !== undefined && (typeof requested !== 'string' || !Object.hasOwn(readers, requested))) {
      throw new Error('invalid_request')
    }
    if (!deps.smoke) await warmShellEnv()
    // The App reads providers one by one so fast accounts render without waiting for
    // the slowest CLI or network probe. no argument still reads every provider.
    const ids = requested === undefined
      ? Object.keys(readers) as ProviderId[]
      : [requested as ProviderId]
    return Promise.all(ids.map(load))
  }
}
