import type { Conversation, ConversationBinding } from '../shared/conversation'
import { managedPiContinuationKey } from '../shared/legacy-rotom'

export type LegacyRotomResolution =
  | { status: 'none' }
  | { status: 'blocked'; reason: string }
  | { status: 'migrate'; bindingId: string; nativeSessionId: string; successorProfileId: string }

export interface UnsettledLegacyRun {
  runId: string
  providerId?: string
  agentProfileId?: string
  cwd?: string
  externalSessionId?: string
}

export interface LegacyRotomBindingDeps {
  /** Verifies the Rotom runtime package for a historical Pi profile id and names its successor. */
  resolveLegacyRotomProfile: (id: string) => Promise<{ id: string } | undefined>
  /** Proves the native transcript still matches this workspace and session before continuation. */
  verifyNativeSession: (input: { cwd: string; nativeSessionId: string; legacyRotom: boolean }) => Promise<boolean>
  unsettledRuns: () => UnsettledLegacyRun[]
}

const READ_ONLY_LEGACY = '旧 Rotom Profile 身份只读，不退回普通 Pi 发送；请改选已验证的 Rotom 新身份。'

/** Canonical pi:rotom stays readable without a live runtime; custom profiles need verified sources. */
export async function isLegacyRotomReadProfile(
  agentProfileId: string | undefined,
  resolveLegacyRotomProfile: (id: string) => Promise<{ id: string } | undefined>
): Promise<boolean> {
  if (!agentProfileId || agentProfileId === 'pi:default') return false
  if (agentProfileId === 'pi:rotom') return true
  if (!/^pi:[a-f0-9]{16}$/.test(agentProfileId)) return false
  return await resolveLegacyRotomProfile(agentProfileId) !== undefined
}

/**
 * Decide whether a Rotom request may safely continue a managed historical Pi/Rotom binding.
 * Only an explicitly bound, Scry-managed, idle, identity-verified legacy session may migrate.
 * External sessions, plain Pi, unverified origins, and ambiguous ownership stay read-only.
 */
export async function resolveLegacyRotomBinding(
  input: { conversation: Conversation; providerId: string; agentProfileId?: string },
  deps: LegacyRotomBindingDeps
): Promise<LegacyRotomResolution> {
  const targetId = input.agentProfileId
  if (input.providerId === 'pi') {
    if (!targetId || targetId === 'pi:default') return { status: 'none' }
    const legacy = targetId === 'pi:rotom' || await deps.resolveLegacyRotomProfile(targetId) !== undefined
    return legacy ? { status: 'blocked', reason: READ_ONLY_LEGACY } : { status: 'none' }
  }
  if (input.providerId !== 'rotom' || !targetId) return { status: 'none' }

  const legacyBindings = input.conversation.bindings.filter((binding) => (
    !binding.retiredReason && Boolean(binding.nativeSessionId)
    && binding.providerId === 'pi' && Boolean(binding.agentProfileId)
  ))
  const candidates: Array<{ binding: ConversationBinding; successorProfileId: string }> = []
  let unresolvedDefault = false
  for (const binding of legacyBindings) {
    const successor = await deps.resolveLegacyRotomProfile(binding.agentProfileId!)
    if (!successor) {
      if (binding.agentProfileId === 'pi:rotom') unresolvedDefault = true
      continue
    }
    if (successor.id === targetId) candidates.push({ binding, successorProfileId: successor.id })
  }
  if (!candidates.length) {
    if (unresolvedDefault && targetId === 'rotom:default') {
      return { status: 'blocked', reason: '未检测到已验证的 Rotom runtime，旧 pi:rotom 绑定仅保留历史读取。' }
    }
    return { status: 'none' }
  }
  if (candidates.length > 1) {
    return { status: 'blocked', reason: '旧 Rotom 绑定不唯一，不能自动合并归属。' }
  }
  const { binding, successorProfileId } = candidates[0]!
  const existingRotom = input.conversation.bindings.find((candidate) => (
    !candidate.retiredReason && candidate.providerId === 'rotom' && candidate.agentProfileId === successorProfileId
  ))
  if (existingRotom) {
    return { status: 'blocked', reason: '对话同时存在旧绑定与 Rotom 绑定，只可读取，不能启动第二个写入者。' }
  }
  if (!managedPiContinuationKey(binding.continuationKey)) {
    return { status: 'blocked', reason: '旧绑定未记录 Scry 托管接续凭证，来源不可证明，仅保留历史读取。' }
  }
  const legacyTurns = input.conversation.turns.filter((turn) => turn.bindingId === binding.id)
  if (legacyTurns.some((turn) => turn.origin === 'dispatch' && turn.delivery.status === 'pending')) {
    return { status: 'blocked', reason: '旧绑定仍有未收敛投递，不能迁移写入者。' }
  }
  const turnRunIds = new Set(legacyTurns.map((turn) => turn.runId))
  const nativeSessionId = binding.nativeSessionId!
  const busy = deps.unsettledRuns().some((run) => (
    run.providerId === 'pi' && run.agentProfileId === binding.agentProfileId
    && (run.cwd ?? '') === input.conversation.cwd
    && (turnRunIds.has(run.runId) || run.externalSessionId === nativeSessionId)
  ))
  if (busy) {
    return { status: 'blocked', reason: '旧 Rotom 运行仍活跃，保持原绑定直到安全释放，未启动第二个写入者。' }
  }
  if (!await deps.verifyNativeSession({ cwd: input.conversation.cwd, nativeSessionId, legacyRotom: true })) {
    return { status: 'blocked', reason: '旧 Rotom 原生会话缺失或身份不匹配，仅保留历史读取。' }
  }
  return { status: 'migrate', bindingId: binding.id, nativeSessionId, successorProfileId }
}
