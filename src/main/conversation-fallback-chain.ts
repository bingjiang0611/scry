import { sameConversationTarget, type Conversation, type ConversationTurn, type DispatchedConversationTurn } from '../shared/conversation'
import { RESUME_FALLBACK_RETIRED, resumeFallbackCommandId } from './conversation-resume-fallback'

export function findResumeFallbackTurn(
  conversation: Pick<Conversation, 'bindings' | 'turns'>,
  original: ConversationTurn
): DispatchedConversationTurn | undefined {
  if (original.origin !== 'dispatch' || original.resumeSessionId === null || original.delivery.status !== 'not_sent') return undefined
  const expected = resumeFallbackCommandId(original.commandId)
  const fallback = conversation.turns.find((candidate): candidate is DispatchedConversationTurn =>
    candidate.origin === 'dispatch' && candidate.commandId === expected)
  if (!fallback || fallback.ordinal <= original.ordinal || fallback.resumeSessionId !== null ||
    fallback.bindingId === original.bindingId) return undefined
  const source = conversation.bindings.find(binding => binding.id === original.bindingId)
  if (!source || source.nativeSessionId !== original.resumeSessionId ||
    source.retiredReason !== RESUME_FALLBACK_RETIRED) return undefined
  const target = conversation.bindings.find(binding => binding.id === fallback.bindingId)
  if (!target || !sameConversationTarget(source, target)) return undefined
  return fallback
}
