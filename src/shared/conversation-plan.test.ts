import { describe, expect, it } from 'vitest'
import { planConversationContinuation, type Conversation } from './conversation'

function conversation(): Conversation {
  const turn = (ordinal: number): Conversation['turns'][number] => ({
    ordinal,
    runId: `run-${ordinal}`,
    items: [{ kind: 'message', id: `item-${ordinal}`, role: 'user', text: `第 ${ordinal} 轮` }]
  }) as unknown as Conversation['turns'][number]
  return {
    format: 1, id: 'conv', cwd: '/w', revision: 1, bindings: [], items: [],
    turns: [turn(1), turn(2), turn(3)]
  } as unknown as Conversation
}

describe('F: a continuation bounded by a synced ordinal', () => {
  it('keeps only the turns after the cursor', () => {
    const plan = planConversationContinuation(conversation(), { providerId: 'codex', continuationKey: 'k' }, undefined, 2)
    expect(plan.kind).toBe('fresh')
    if (plan.kind === 'blocked') throw new Error(plan.reason)
    expect(plan.missingItems.map((item) => (item as { id?: string }).id)).toEqual(['item-3'])
  })

  it('hands over the whole conversation when there is no cursor', () => {
    for (const cursor of [null, undefined]) {
      const plan = planConversationContinuation(conversation(), { providerId: 'codex', continuationKey: 'k' }, undefined, cursor)
      if (plan.kind === 'blocked') throw new Error(plan.reason)
      expect(plan.missingItems.map((item) => (item as { id?: string }).id)).toEqual(['item-1', 'item-2', 'item-3'])
    }
  })

  it('a cursor past the last turn hands over nothing', () => {
    const plan = planConversationContinuation(conversation(), { providerId: 'codex', continuationKey: 'k' }, undefined, 9)
    if (plan.kind === 'blocked') throw new Error(plan.reason)
    expect(plan.missingItems).toEqual([])
  })
})

describe('F: the continuation only trusts the target Provider', () => {
  it('a binding for another Provider does not bound the handoff', () => {
    const base = conversation()
    const withBinding = {
      ...base,
      bindings: [{ id: 'b1', providerId: 'codex', agentProfileId: undefined, cwd: '/w', nativeSessionId: 'native-codex' }]
    } as unknown as Conversation
    const plan = planConversationContinuation(withBinding, { providerId: 'qoder', continuationKey: 'k' }, undefined, null)
    if (plan.kind === 'blocked') throw new Error(plan.reason)
    expect(plan.kind).toBe('fresh')
    expect(plan.missingItems).toHaveLength(3)
  })
})
