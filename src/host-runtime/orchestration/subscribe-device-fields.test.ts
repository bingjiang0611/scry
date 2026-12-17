import { expect, it } from 'vitest'
import { deviceEventPayload, deviceSessionOutcome } from './subscribe-device-fields'
import { projectSubscribeSession } from './subscribe-sessions'
import type { SessionProjectionRow } from './types'

it('ships display evidence without indirectly exposing a private fork or answer identity', () => {
  const payload = deviceEventPayload({
    sessionKey: 'visible', parentSessionKey: 'outside', rootSessionKey: 'outside',
    lineage: { source: { sessionKey: 'outside', runId: 'private-run' } },
    answerId: 'saved-answer', answerSha256: 'private-hash', answeredBy: 'peer:private-fingerprint',
    appRunId: 'local-id', contentRef: 'raw-content',
    cwd: '/work/visible', provider: 'codex', title: 'Session title',
    catalog: { nativeSessionId: 'visible', projectCwd: '/private/project', preview: null, runtimeProvider: null },
    outcome: { value: 'failed', quality: 'exact', status: 'available', source: ['/private/output'] }
  }, cwd => cwd === '/work/visible')
  expect(payload).toEqual({
    sessionKey: 'visible', cwd: '/work/visible', provider: 'codex', title: 'Session title',
    catalog: { nativeSessionId: 'visible', projectCwd: null, preview: null, runtimeProvider: null },
    outcome: { value: 'failed', quality: 'exact', status: 'available' }
  })
})

it('ships session outcomes in the device contract vocabulary', () => {
  expect(deviceSessionOutcome({ value: 'settled', quality: 'exact', status: 'available', source: ['provider'] }))
    .toEqual({ value: 'completed', quality: 'exact', status: 'available' })
  expect(deviceSessionOutcome({ value: 'failed', quality: 'exact', status: 'available', source: ['provider'] }))
    .toEqual({ value: 'failed', quality: 'exact', status: 'available' })
  expect(deviceSessionOutcome({ value: 'invented', quality: 'exact', status: 'available', source: ['provider'] })).toBeNull()
  expect(deviceSessionOutcome(null)).toBeNull()
})

it('normalizes remote session rows without changing local projection rows', () => {
  const row: SessionProjectionRow = {
    sessionKey: 's1', conversationId: null, provider: 'codex', profile: null, cwd: '/work', title: null,
    ts: 1, pinnedAt: null, archivedAt: null, lastRunId: 'run-1',
    lastRunOutcome: { value: 'settled', quality: 'exact', status: 'available', source: ['provider'] },
    activeRunId: null, pendingQuestions: 0, legacy: false, revSeq: 1, catalog: null,
    parentSessionKey: null, rootSessionKey: null, lineage: null, createdBy: null
  }
  expect(projectSubscribeSession(row, () => true, 'remote').lastRunOutcome)
    .toEqual({ value: 'completed', quality: 'exact', status: 'available' })
  expect(projectSubscribeSession(row, () => true, 'local').lastRunOutcome).toEqual(row.lastRunOutcome)
})
