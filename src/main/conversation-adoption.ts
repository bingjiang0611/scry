import { createHash } from 'node:crypto'
import type { AppSession } from './app-store'
import type { ConversationAdoptionPreview, ConversationLegacySource } from '../shared/conversation-api'
import type { ConversationSeed } from './conversation-store'
import { assertConversationHistoryReadable, conversationItemsFromTrace } from './conversation-history'
import { SESSION_TITLE_MAX_LENGTH } from '../shared/session-title'
import { readTraceArchiveForMigration } from './transcript-archive'
import { parseConversationTarget } from './conversation-service'

export function parseConversationLegacySource(value: unknown): ConversationLegacySource {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('迁移源请求无效')
  const source = value as Record<string, unknown>
  if (Object.keys(source).some(key => !['providerId', 'agentProfileId', 'cwd', 'externalSessionId'].includes(key)) ||
    typeof source.cwd !== 'string' || !source.cwd || typeof source.externalSessionId !== 'string' || !source.externalSessionId) {
    throw new Error('迁移仅支持已登记的本机会话和工作区')
  }
  const target = parseConversationTarget({ providerId: source.providerId, agentProfileId: source.agentProfileId })
  // 迁移源比发送目标窄：只有这三个 Provider 的旧入口会被 App 捕获归档接管。
  // 必须在这里拦住 Qoder/OpenCode，否则下面的 cast 会造出超出声明类型的源。
  if (target.providerId !== 'claude' && target.providerId !== 'codex' && target.providerId !== 'pi' && target.providerId !== 'rotom') {
    throw new Error('迁移源 Provider 不受支持；仅支持 Claude/Codex/Pi/Rotom')
  }
  return { providerId: target.providerId,
    ...(target.agentProfileId ? { agentProfileId: target.agentProfileId } : {}),
    cwd: source.cwd, externalSessionId: source.externalSessionId }
}

/** Pure archive read. Caller holds the existing provider/cwd admission and checks live writers. */
export async function prepareConversationAdoption(userData: string, source: ConversationLegacySource, catalog: AppSession, requireHandoff = false): Promise<{
  preview: ConversationAdoptionPreview
  seed: ConversationSeed
}> {
  const archive = await readTraceArchiveForMigration({ userDataDir: userData, cwd: source.cwd,
    providerId: source.providerId, sessionId: source.externalSessionId })
  if (!archive?.turns.length) throw new Error('没有可完整迁入的 App 捕获归档；旧入口保留')
  const turns: ConversationSeed['turns'] = []
  for (const turn of archive.turns) {
    if (!turn.done) throw new Error('捕获尚未收敛，旧入口保留')
    const pending = new Map<string, string>()
    const accepted = new Set<string>()
    for (const event of turn.items) {
      const receipt = event.steer
      if (!receipt && event.stage !== 'steer') continue
      if (!receipt || event.stage !== 'steer' || event.runId !== turn.runId || !receipt.messageId ||
        typeof receipt.prompt !== 'string' || accepted.has(receipt.messageId) ||
        (pending.has(receipt.messageId) && pending.get(receipt.messageId) !== receipt.prompt)) {
        throw new Error('Steer 归属或正文不一致，旧入口保留')
      }
      const { messageId, status } = receipt
      if (status === 'pending') pending.set(messageId, receipt.prompt)
      else {
        if (status === 'accepted') accepted.add(messageId)
        else if (status !== 'rejected' && status !== 'unavailable' && status !== 'restarted') {
          throw new Error('Steer 回执未知，旧入口保留')
        }
        pending.delete(messageId)
      }
    }
    if (pending.size) throw new Error('Steer 回执未收敛，旧入口保留')
    turns.push({ runId: turn.runId,
      items: await conversationItemsFromTrace({ userData, conversation: { cwd: source.cwd }, runId: turn.runId,
        userText: turn.userText, items: turn.items }),
      nativeItems: [],
      archive: { sessionId: source.externalSessionId, ...(turn.providerTurnId ? { providerTurnId: turn.providerTurnId } : {}) } })
  }
  if (requireHandoff) {
    // Preserve complete captured text, including partial work from terminal failures.
    // Historical attachments stay in the archive/UI, never in the handoff payload.
    // The current target, input budget and retrieval tool are checked on Send.
    await assertConversationHistoryReadable(userData, {
      id: source.externalSessionId,
      cwd: source.cwd,
      bindings: [{ id: source.externalSessionId, providerId: source.providerId, agentProfileId: source.agentProfileId,
        continuationKey: 'unverified-legacy', nativeSessionId: source.externalSessionId }],
      turns: turns.map((turn, index) => ({ ...turn, ordinal: index + 1, bindingId: source.externalSessionId, origin: 'imported' as const }))
    }, turns.flatMap(turn => turn.items))
  }
  const title = catalog.title ?? (catalog.preview.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, SESSION_TITLE_MAX_LENGTH) || '对话')
  const fingerprint = createHash('sha256').update(JSON.stringify({ source, archive, turns, title,
    pinnedAt: catalog.pinnedAt, archivedAt: catalog.archivedAt })).digest('hex')
  return {
    preview: { source, fingerprint, title, turnCount: turns.length },
    seed: { target: { providerId: source.providerId, ...(source.agentProfileId ? { agentProfileId: source.agentProfileId } : {}), continuationKey: `unverified-legacy:${fingerprint}` },
      nativeSessionId: source.externalSessionId, retiredReason: '旧捕获未记录可证明的接续身份；后续需明确新建原生上下文',
      adoptionFingerprint: fingerprint, title, pinnedAt: catalog.pinnedAt, archivedAt: catalog.archivedAt, turns }
  }
}
