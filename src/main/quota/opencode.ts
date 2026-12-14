import { dirname, join } from 'node:path'
import type { QuotaResult } from '../../shared/agent-quota'
import { openCodeMcpAuthFile, sanitizeOpenCodeAuth } from '../providers/opencode-server'
import type { QuotaContext } from './context'
import { connectedQuotas, readOptionalJson } from './oauth'

export async function readOpenCodeQuota(ctx: QuotaContext): Promise<QuotaResult> {
  const { env, home } = ctx
  const data = dirname(openCodeMcpAuthFile({ ...env, HOME: home }))
  const auth = {
    ...sanitizeOpenCodeAuth(await readOptionalJson(join(data, 'auth.json'))),
    ...sanitizeOpenCodeAuth(env.OPENCODE_AUTH_CONTENT ? JSON.parse(env.OPENCODE_AUTH_CONTENT) : {})
  }
  const go = auth['opencode-go']
  return connectedQuotas(ctx, {
    openAI: auth.openai, goKey: go?.type === 'api' ? go.key : undefined, count: Object.keys(auth).length
  })
}
