import { describe, expect, it } from 'vitest'
import type { ConversationSummary } from '@shared/conversation-api'
import type { ProjectMeta } from './env'
import { conversationOwningRun, conversationOwningSession } from './managed-session-route'

const conversation = (overrides: Partial<ConversationSummary>): ConversationSummary => ({
  id: 'conversation-1',
  cwd: '/repo',
  title: 'hello',
  revision: 2,
  createdAt: 1,
  updatedAt: 2,
  ...overrides
}) as ConversationSummary

const project = (cwd: string, conversations: ConversationSummary[]): ProjectMeta => ({
  cwd, name: 'repo', sessions: [], conversations
}) as unknown as ProjectMeta

describe('managed session routing', () => {
  it('routes a legacy session to the conversation holding its active run', () => {
    const owning = conversationOwningSession(
      [project('/repo', [conversation({ activeRunId: 'run-1' })])],
      ['session-1', 'run-1']
    )
    expect(owning?.id).toBe('conversation-1')
  })

  it('routes by conversation id even when the conversation has no active run', () => {
    const owning = conversationOwningSession(
      [project('/repo', [conversation({ id: 'conversation-1' })])],
      ['conversation-1']
    )
    expect(owning?.id).toBe('conversation-1')
  })

  it('does not route a plain legacy session to an unrelated conversation', () => {
    const owning = conversationOwningSession(
      [project('/repo', [conversation({ activeRunId: 'run-1' })])],
      ['session-1']
    )
    expect(owning).toBeUndefined()
  })


  it('finds the owning conversation in a fresh list after adoption is refused', () => {
    const owning = conversationOwningRun(
      [conversation({ id: 'other' }), conversation({ id: 'managed', lastTurn: { runId: 'run-9' } as ConversationSummary['lastTurn'] })],
      ['run-9']
    )
    expect(owning?.id).toBe('managed')
  })
})
