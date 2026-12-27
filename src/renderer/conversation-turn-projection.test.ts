import { describe, expect, it } from 'vitest'
import type { ConversationPage } from '@shared/conversation-api'
import type { ActiveRun } from '@shared/trace'
import {
  conversationTraceRunId, conversationLiveRun, canAnswerConversationQuestion,
  missingConversationTurns, projectConversationTurns
} from './conversation-turn-projection'

const pageTurn = (runId: string, extra: Partial<ConversationPage['turns'][number]> = {}): ConversationPage['turns'][number] => ({
  ordinal: 1, runId, bindingId: 'binding', providerId: 'codex', commandId: `command-${runId}`,
  delivery: { status: 'pending' }, ...extra
}) as ConversationPage['turns'][number]

describe('live ownership of a promoted or delegated conversation turn', () => {
  const owner = { id: 'child', cwd: '/repo' }
  const page: ConversationPage = {
    summary: { ...owner, activeRunId: 'ledger', title: 'child', revision: 1, turnCount: 1 },
    bindings: [], projection: { sessionKey: owner.id, revSeq: 2 },
    turns: [pageTurn('app', { commandId: 'ledger', submittedPrompt: 'work' })]
  }
  const question = { runId: 'app', questionId: 'q', questions: [] }
  const run: ActiveRun = { runId: 'app', conversationId: owner.id, cwd: owner.cwd, userText: 'work', items: [], done: false,
    pendingQuestions: [question] }

  it('keeps replies but never restores a delegation notice from a live trace or local receipt', () => {
    const text = '（委派结果通知）ref:result:child@1'
    const reply = { id: 'reply', runId: 'app', ts: '', kind: 'model' as const, stage: 'text', text: 'Checked' }
    const live = { ...run, userText: text, items: [reply] }
    const turn = pageTurn('app', { commandId: 'ledger' })
    const notice = { ...turn, delegationNotice: true as const }
    const input = { pageTurns: [notice], activeRunId: 'app', cwd: '/repo', pending: { commandId: 'ledger', prompt: text } }
    expect(projectConversationTurns({ ...input, live })).toMatchObject([{ userText: '', items: [reply], done: false }])
    expect(projectConversationTurns({ ...input, live: undefined })).toMatchObject([{ userText: '', done: false }])
    expect(projectConversationTurns({ ...input, live, pageTurns: [turn] })[0]?.userText).toBe(text)
  })

  it('subscribes and renders by App run ID while preserving the ledger ID for host actions', () => {
    const id = conversationTraceRunId(page, owner)
    expect(id).toBe('app')
    expect(page.summary.activeRunId).toBe('ledger')
    const live = conversationLiveRun(owner, id, run)
    expect(live?.pendingQuestions).toEqual([question])
    expect(canAnswerConversationQuestion(live, question)).toBe(true)
    expect(projectConversationTurns({ pageTurns: page.turns, activeRunId: id, live, cwd: owner.cwd }))
      .toMatchObject([{ runId: 'app', userText: 'work', done: false }])
    expect(missingConversationTurns(page.turns, id, live)).toEqual([])
    expect(conversationTraceRunId({ ...page, summary: { ...page.summary, activeRunId: 'app' } }, owner)).toBe('app')
    expect(conversationLiveRun(owner, id, { ...run, cwd: undefined })).toBeDefined()
  })

  it('never chooses an unrelated or ambiguous pending turn or a settled command', () => {
    expect(conversationTraceRunId(page, { ...owner, id: 'parent' })).toBeUndefined()
    expect(conversationTraceRunId(page, { ...owner, cwd: '/other' })).toBeUndefined()
    expect(conversationTraceRunId({ ...page, projection: { sessionKey: 'other', revSeq: 1 } }, owner)).toBeUndefined()
    expect(conversationTraceRunId({ ...page, turns: [pageTurn('other')] }, owner)).toBeUndefined()
    expect(conversationTraceRunId({ ...page, turns: [...page.turns, pageTurn('ledger')] }, owner)).toBeUndefined()
    expect(conversationTraceRunId({ ...page, turns: [pageTurn('app', {
      commandId: 'ledger', delivery: { status: 'unknown', reason: 'lost' }
    })] }, owner)).toBeUndefined()
  })

  it('rejects stale questions and foreign or unowned snapshots, even with the same question ID', () => {
    for (const other of [{ runId: 'old' }, { conversationId: 'sibling' }, { conversationId: undefined }, { cwd: '/other' }]) {
      expect(conversationLiveRun(owner, 'app', { ...run, ...other })).toBeUndefined()
    }
    expect(conversationLiveRun(owner, undefined, run)).toBeUndefined()
    expect(canAnswerConversationQuestion(run, { ...question, runId: 'ledger' })).toBe(false)
    expect(canAnswerConversationQuestion({ ...run, done: true }, question)).toBe(false)
    expect(canAnswerConversationQuestion({ ...run, pendingQuestions: [] }, question)).toBe(false)
    expect(canAnswerConversationQuestion({ ...run, pendingQuestions: [{ ...question, runId: 'other' }] }, question)).toBe(false)
  })
})

describe('conversation timeline projection', () => {
  it('shows a running turn whose live stream has not answered as running, with the submitted prompt', () => {
    const turns = [pageTurn('run-1', { unavailableReason: '历史正文需从其权威归档读取' })]
    const projected = projectConversationTurns({ pageTurns: turns, activeRunId: 'run-1', live: undefined, cwd: '/repo',
      pending: { commandId: 'command-run-1', prompt: 'side chat question' } })
    // Before this, the turn was dropped and the side chat read as "send result not confirmed"
    // with "history must be read from its archive" for as long as the run lasted.
    expect(projected).toEqual([{ runId: 'run-1', ordinal: 1, providerId: 'codex', cwd: '/repo',
      userText: 'side chat question', items: [], done: false }])
    expect(missingConversationTurns(turns, 'run-1', undefined)).toEqual([])
  })

  it('never lends another submission’s prompt to the running turn', () => {
    const projected = projectConversationTurns({ pageTurns: [pageTurn('run-1')], activeRunId: 'run-1', live: undefined,
      cwd: '/repo', pending: { commandId: 'another-command', prompt: 'not this one' } })
    expect(projected[0]?.userText).toBe('')
  })

  it('shows the turn’s stored prompt when the live stream and local receipt are absent', () => {
    const projected = projectConversationTurns({
      pageTurns: [pageTurn('run-1', { submittedPrompt: 'why is the icon like this' })],
      activeRunId: 'run-1', live: undefined, cwd: '/repo'
    })
    expect(projected[0]?.userText).toBe('why is the icon like this')
  })

  it('does not replace the turn’s stored prompt with another submission', () => {
    const projected = projectConversationTurns({
      pageTurns: [pageTurn('run-1', { submittedPrompt: 'stored' })],
      activeRunId: 'run-1', live: undefined, cwd: '/repo',
      pending: { commandId: 'another-command', prompt: 'not this one' }
    })
    expect(projected[0]?.userText).toBe('stored')
  })

  it('fills an empty live stream from the turn’s own prompt', () => {
    const live = { runId: 'run-1', userText: '', items: [{ kind: 'model' }], done: false } as unknown as ActiveRun
    const projected = projectConversationTurns({
      pageTurns: [pageTurn('run-1', { submittedPrompt: 'why is the icon like this' })],
      activeRunId: 'run-1', live, cwd: '/repo',
      pending: { commandId: 'another-command', prompt: 'not this one' }
    })
    expect(projected[0]?.userText).toBe('why is the icon like this')
    expect(projected[0]?.items).toEqual([{ kind: 'model' }])
  })

  it('keeps a live stream’s own user text', () => {
    const live = { runId: 'run-1', userText: 'live question', items: [], done: false } as unknown as ActiveRun
    const projected = projectConversationTurns({
      pageTurns: [pageTurn('run-1', { submittedPrompt: 'stored' })],
      activeRunId: 'run-1', live, cwd: '/repo'
    })
    expect(projected[0]?.userText).toBe('live question')
  })

  it('does not invent a settled turn from a stored prompt', () => {
    const turns = [pageTurn('run-1', { submittedPrompt: 'kept', delivery: { status: 'unknown', reason: 'no receipt' } })]
    expect(projectConversationTurns({ pageTurns: turns, activeRunId: undefined, live: undefined, cwd: '/repo' })).toEqual([])
  })

  it('uses the live stream for the running turn and the archive for settled ones', () => {
    const live = { runId: 'run-2', userText: 'live question', items: [], done: false } as unknown as ActiveRun
    const settled = { runId: 'run-1', userText: 'old question', items: [], done: true }
    const turns = [pageTurn('run-1', { history: settled } as never), pageTurn('run-2', { ordinal: 2 })]
    const projected = projectConversationTurns({ pageTurns: turns, activeRunId: 'run-2', live, cwd: '/repo' })
    expect(projected.map(turn => [turn.runId, turn.userText, turn.done])).toEqual([
      ['run-1', 'old question', true], ['run-2', 'live question', false]])
  })

  it('still reports a settled turn without a record as missing, and does not invent it', () => {
    const turns = [pageTurn('run-1', { delivery: { status: 'unknown', reason: 'no receipt' } } as never)]
    expect(projectConversationTurns({ pageTurns: turns, activeRunId: undefined, live: undefined, cwd: '/repo' })).toEqual([])
    expect(missingConversationTurns(turns, undefined, undefined).map(turn => turn.runId)).toEqual(['run-1'])
  })
})
