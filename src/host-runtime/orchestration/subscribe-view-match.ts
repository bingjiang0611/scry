import type { SubscribeView } from '../../shared/orchestration-subscribe'
import type { OrchestrationEventRow } from './types'

const SESSION_VIEW_EVENTS = new Set([
  'session.created',
  'session.renamed',
  'session.pinned',
  'session.unpinned',
  'session.archived',
  'session.restored',
  'session.deleted',
  'session.withdrawn',
  'session.forked',
  'session.discovered',
  'session.imported',
  'session_message.approval',
  'session_message.grant_recorded',
  'session_message.grant_revoked',
  'session_message.sent',
  'turn.began',
  'turn.delivery',
  'run.intent_recorded',
  'run.settled',
  'run.failed',
  'run.cancelled',
  'run.interrupted',
  'run.question_opened',
  'run.question_closed'
])

export function matchesViews(event: OrchestrationEventRow, views: ReadonlySet<SubscribeView>, detailSessionKey?: string): boolean {
  if (views.has('activeRuns') && event.type.startsWith('run.')) return true
  if (views.has('sessions') && SESSION_VIEW_EVENTS.has(event.type)) return true
  if (views.has('detail') && detailSessionKey && event.sessionKey === detailSessionKey) return true
  return false
}
