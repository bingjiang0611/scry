import { isAbsolute, join } from 'node:path'
import type { QuotaResult } from '../../shared/agent-quota'
import type { QuotaContext } from './context'
import { connectedQuotas, readOptionalJson } from './oauth'
import { record } from './windows'

export async function readPiQuota(ctx: QuotaContext): Promise<QuotaResult> {
  const configured = ctx.env.PI_CODING_AGENT_DIR || join(ctx.home, '.pi', 'agent')
  const dir = configured === '~' ? ctx.home : configured.startsWith('~/') ? join(ctx.home, configured.slice(2)) : configured
  if (!isAbsolute(dir)) return { status: 'unavailable', reason: 'Pi 配置目录取决于工作区，无法确定账号' }
  const [auth, models] = await Promise.all(['auth.json', 'models.json'].map(file => readOptionalJson(join(dir, file))))
  const providers = record(models.providers)
  const codex = record(providers['openai-codex']).baseUrl ? undefined : auth['openai-codex']
  const go = record(auth['opencode-go'])
  const key = go.key === 'OPENCODE_API_KEY' ? ctx.env.OPENCODE_API_KEY?.trim() : go.key
  return connectedQuotas(ctx, {
    openAI: codex,
    goKey: go.type === 'api_key' && !record(providers['opencode-go']).baseUrl ? key : undefined,
    piQoder: record(providers.qoder).baseUrl ? undefined : auth.qoder,
    count: Object.keys(auth).length
  })
}
