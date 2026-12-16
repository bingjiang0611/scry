import type { ConversationPage, ConversationSummary } from '@shared/conversation-api'
import { PROVIDER_REWIND_SUPPORT } from '@shared/provider'

const NO_FORKABLE_RUNS: ReadonlySet<string> = new Set()

/**
 * Turns that may create a native fork. A side chat owns no native continuation of its
 * source, so it never advertises a fork action that main would reject.
 */
export function forkableRunIdsOf(
  conversation: Pick<ConversationSummary, 'sideChat'>,
  page: ConversationPage | undefined
): ReadonlySet<string> {
  if (conversation.sideChat) return NO_FORKABLE_RUNS
  return new Set((page?.turns ?? []).filter(turn =>
    turn.delivery.status === 'accepted' &&
    page?.bindings.some(binding => binding.id === turn.bindingId && binding.nativeSessionId && !binding.retiredReason))
    .map(turn => turn.runId))
}

/**
 * G6: turns whose Provider exposes a native revert. The entry is offered only where the host can actually
 * make the Provider forget the discarded turns; anywhere else it would discard the App's copy alone.
 */
export function rewindRunIdsOf(page: ConversationPage | undefined): ReadonlySet<string> {
  const bindings = page?.bindings ?? []
  return new Set((page?.turns ?? []).filter(turn => {
    const binding = bindings.find(item => item.id === turn.bindingId)
    return Boolean(binding && PROVIDER_REWIND_SUPPORT[binding.providerId] && binding.nativeSessionId && !binding.retiredReason)
  }).map(turn => turn.runId))
}
