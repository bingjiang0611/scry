import { describe, expect, it } from 'vitest'
import type { ConversationPage } from '@shared/conversation-api'
import { resolvePendingSubmission, settlePendingSubmission } from './composer-pending'
import { createComposerDraftStore, type ComposerDraft } from './composer-drafts'

type Turn = ConversationPage['turns'][number]

function turn(commandId: string, delivery: Turn['delivery'], fallback?: Turn['fallback']): Turn {
  return {
    ordinal: 1,
    runId: `run-${commandId}`,
    bindingId: 'binding-1',
    providerId: 'codex',
    commandId,
    delivery,
    ...(fallback ? { fallback } : {})
  }
}

describe('pending submission follows the verified fallback outcome', () => {
  it('clears the original pending receipt when its fallback was accepted', () => {
    const store = createComposerDraftStore(new Map<string, ComposerDraft>([
      ['d', {
        input: '', attachments: [],
        pending: {
          commandId: 'original-command', conversationId: 'child-1', prompt: 'original', attachments: [],
          target: { providerId: 'codex', permissionMode: 'default' },
          selectedItems: [], expectedRevision: 1, expectedContinuationKey: 'identity-a',
          phase: 'dispatched', submittedAt: 1
        }
      }]
    ]))
    const turns = [turn('original-command', { status: 'not_sent', reason: 'resume unavailable' }, {
      commandId: 'original-command:resume-fallback:abc', runId: 'run-fallback',
      delivery: { status: 'accepted', nativeSessionId: 'native-c', outcome: 'completed', nativeItems: [] }
    })]
    const resolution = settlePendingSubmission({
      draftStore: store, draftKey: 'd', commandId: 'original-command', turns
    })
    expect(resolution).toEqual({ kind: 'accepted' })
    expect(store.getSnapshot().get('d')?.pending).toBeUndefined()
  })

  it('keeps Pending and unknown fallbacks distinct from a final not_sent', () => {
    const base = turn('original-command', { status: 'not_sent', reason: 'resume unavailable' })
    const pending = { ...base, fallback: {
      commandId: 'original-command:resume-fallback:abc', runId: 'run-fallback',
      delivery: { status: 'pending' as const }
    } }
    expect(resolvePendingSubmission({ commandId: 'original-command' }, [pending])).toEqual({ kind: 'pending' })
    const unknown = { ...base, fallback: {
      commandId: 'original-command:resume-fallback:abc', runId: 'run-fallback',
      delivery: { status: 'unknown' as const, reason: 'fallback receipt lost' }
    } }
    expect(resolvePendingSubmission({ commandId: 'original-command' }, [unknown]))
      .toEqual({ kind: 'unknown', reason: 'fallback receipt lost' })
    const failed = { ...base, fallback: {
      commandId: 'original-command:resume-fallback:abc', runId: 'run-fallback',
      delivery: { status: 'not_sent' as const, reason: 'fresh refused' }
    } }
    expect(resolvePendingSubmission({ commandId: 'original-command' }, [failed])).toEqual({ kind: 'not_sent' })
  })
})
