import type { AgentInputAttachment } from '../../shared/runtime'
import type { AcpInitializeResult } from './acp-client'
import { antigravityExecutable } from './antigravity-launch'
import { antigravityContinuationKey } from './host-continuation-identity'
import type { ProviderRunRequest } from './types'

export async function verifyAntigravityInput(request: ProviderRunRequest, home: string, env: NodeJS.ProcessEnv): Promise<void> {
  if (!request.expectedContinuationKey) return
  const key = await antigravityContinuationKey(
    { providerId: 'antigravity', cwd: request.cwd, agentProfileId: request.agentProfileId },
    home, antigravityExecutable(), env
  )
  if (key !== request.expectedContinuationKey) throw new Error('Antigravity 接续身份已变化，输入未投递')
}

export function verifyPromptResponse(result: unknown, sessionId: string): string {
  if (result && typeof result === 'object' && 'stopReason' in result &&
    typeof result.stopReason === 'string' &&
    ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'].includes(result.stopReason) &&
    (!('sessionId' in result) || result.sessionId === sessionId)) return result.stopReason
  throw new Error('Antigravity ACP session/prompt 响应无效，无法确认输入接收')
}

export function buildPromptBlocks(
  prompt: string,
  attachments: readonly AgentInputAttachment[],
  init: AcpInitializeResult
): Array<Record<string, unknown>> {
  const blocks: Array<Record<string, unknown>> = []
  if (prompt) blocks.push({ type: 'text', text: prompt })
  const supportsImage = init.agentCapabilities?.promptCapabilities?.image !== false
  for (const att of attachments) {
    const kind = (att as { kind?: string }).kind
    if (kind === 'audio') {
      throw new Error('Antigravity ACP 不支持音频附件（promptCapabilities.audio=false）')
    }
    if (att.kind === 'image') {
      if (!supportsImage) throw new Error('Antigravity ACP 当前不支持图片附件')
      blocks.push({ type: 'image', data: att.dataBase64, mimeType: att.mimeType })
    } else if (att.path) {
      blocks.push({ type: 'text', text: `[Attachment path: ${att.path}]` })
    }
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
  return blocks
}
