import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { bindNativeSession } from '../host-runtime/orchestration/native-session-bindings'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import type { AgentCallerIdentity } from '../shared/session-messaging'
import { acceptSessionDelegate, completeDelegation, delegationReservation } from './session-delegation'
import { readDelegationTask, syncDelegationDeliveriesForParent } from './session-delegation-delivery'
import { projectChatTasks, projectCoordinatorNote } from './project-chat-tasks'
import { toggleMessaging } from './message-approval'

let cwd: string
let sink: EventSink
const root = randomUUID()
const first = randomUUID()
const caller = { sessionKey: root, providerSessionKey: 'test-provider', runId: first, hop: 0, grantId: '' }
const provider = 'codex'

function command(type: OrchestrationCommand['type'], payload: Record<string, unknown>) {
  const result = sink.execute({
    type, commandId: randomUUID(), actor: 'user:local', scope: 'local', at: Date.now(),
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  } as OrchestrationCommand)
  expect(result).toMatchObject({ kind: 'accepted' })
}

function start(sessionKey: string, runId: string, origin = 'local') {
  command('run.submit', {
    provider, profile: null, cwd, sessionKey, runId, origin, permissionMode: 'default',
    claimMode: 'immediate', dispatchImmediately: true
  })
}

async function delegate(title: string, pending = false, runId: string = first, owner: AgentCallerIdentity = caller) {
  const clientRequestId = randomUUID()
  const workspaceKeyFor = () => cwd
  const result = await acceptSessionDelegate({
    caller: { ...owner, runId }, request: { title, clientRequestId, task: 'PRIVATE TASK BODY' }
  }, { sink, now: Date.now, workspaceKeyFor })
  expect(result).toMatchObject({ status: 'accepted', stage: 'accepted' })
  const row = delegationReservation(owner.sessionKey, clientRequestId)
  if (!pending) {
    const created = await completeDelegation(sink, row.delegationId, { prepareTrustGate: () => {}, workspaceKeyFor })
    expect(created.outcome).toBe('done')
    command('run.effect_result', { runId: row.firstRunId, step: 'admitted_and_dispatched' })
  }
  return row
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'scry-project-tasks-'))
  sink = EventSink.open({ userDataDir: cwd })
  command('session.create', { sessionKey: root, conversationId: root, cwd, provider, profile: null })
  start(root, first)
})

afterEach(() => {
  vi.restoreAllMocks()
  sink.close()
  rmSync(cwd, { recursive: true, force: true })
})

describe('project task snapshots', () => {
  it('keeps urgent decisions while surfacing related work beyond the six newest threads', async () => {
    const question = await delegate('确认发布范围')
    command('run.effect_result', { runId: question.firstRunId, step: 'question_opened', questionId: 'scope' })
    await delegate('工作台定时任务入口')
    for (let i = 0; i < 7; i++) await delegate('Other ' + i, true)
    const note = projectCoordinatorNote(sink, root, cwd, first, '把定时任务放在工作台。PRIVATE QUESTION')!
    expect(note).not.toContain('PRIVATE QUESTION')
    expect(note).toContain('工作台定时任务入口')
    expect(note).toContain('确认发布范围')
    expect(note.indexOf('确认发布范围')).toBeLessThan(note.indexOf('工作台定时任务入口'))
    expect(note).toContain('Other 6')
    expect(note).not.toContain('Other 2')
    expect(note.match(/"title":/g)).toHaveLength(6)
    expect(note).not.toContain('"continueThread"')
  })

  it.each(['takeover', 'revoked', 'disabled', 'archive'])('withdraws the hint after %s even for a claimed result', async change => {
    const { childSessionKey: key, firstRunId: taskId } = await delegate('定时任务入口')
    bindNativeSession(sink, { sessionId: 'private-id', provider, profile: null, cwd }, key)
    command('run.effect_result', { runId: taskId, step: 'settled' })
    expect(readDelegationTask(sink, { caller, taskId })).toMatchObject({ confirmed: true })
    const note = () => projectCoordinatorNote(sink, root, cwd, first)
    expect(note()).toContain('"continueThread"')
    expect(note()).not.toContain('private-id')
    if (change === 'takeover') {
      const local = randomUUID()
      start(key, local)
      command('run.effect_result', { runId: local, step: 'settled' })
    } else if (change === 'disabled') toggleMessaging(sink, Date.now(), key, false)
    else if (change === 'archive') command('session.archive', { sessionKey: key })
    else command('session_message.revoke', { grantId: sink.getRun(taskId)?.grantId })
    expect(note()).not.toContain('"continueThread"')
  })

  it('limits direct answers to discussion and does not offer a busy thread for another edit', async () => {
    await delegate('工作台定时任务入口')
    const note = projectCoordinatorNote(sink, root, cwd, first)!
    expect(note).toContain('小改动也要委派')
    expect(note).toContain('工作台定时任务入口')
    expect(note).not.toContain('"continueThread"')
  })

  it('keeps receipts untouched, including a queued result, and exposes only the direct child in this cwd', async () => {
    const { firstRunId: taskId, childSessionKey } = await delegate('Review changes')
    const answer = sink.bodyStore.prepareBody('PRIVATE RESULT', true)
    command('run.effect_result', { runId: taskId, step: 'settled' })
    command('run.effect_result', { runId: taskId, step: 'finalized', contentRef: JSON.stringify(answer) })
    expect(projectChatTasks(sink, root, cwd).tasks[0].delivery).toBe('pending')
    syncDelegationDeliveriesForParent(sink, first)
    const before = sink.listEvents()
    const reads = vi.spyOn(sink.bodyStore, 'readBody')
    const snapshot = projectChatTasks(sink, root, cwd)
    expect(snapshot).toMatchObject({ hasMore: false, tasks: [{
      title: 'Review changes', taskId, parentRunId: first, conversationId: childSessionKey,
      providerId: provider, status: 'completed', delivery: 'delivered'
    }] })
    expect(projectChatTasks(sink, root, join(cwd, 'different')).tasks).toEqual([])
    expect(projectChatTasks(sink, root, cwd)).toEqual(snapshot)
    expect(JSON.stringify(snapshot)).not.toContain('PRIVATE')
    expect(projectCoordinatorNote(sink, root, cwd, first)).not.toContain('PRIVATE')
    expect(reads.mock.calls.some(([ref]) => ref.sha256 === answer.sha256)).toBe(false)
    expect(sink.listEvents()).toEqual(before)
    expect(readDelegationTask(sink, { caller, taskId })).toMatchObject({ confirmed: true, result: { text: 'PRIVATE RESULT' } })
    expect(projectChatTasks(sink, root, cwd).tasks[0].delivery).toBe('confirmed')
  })

  it.each([
    'Fix (/Users/alice/private-repo)', '检查:/Users/alice/private-repo', '检查「~/private-repo」',
    '检查/private-repo', 'Review=C:\\Users\\alice\\private-repo', 'Open[C:/private-repo]',
    'Share: \\\\host\\private-repo', 'file:///Users/alice/private-repo'
  ])('omits absolute paths from both the client snapshot and the coordinator note: %s', async title => {
    await delegate(title, true)
    expect(projectChatTasks(sink, root, cwd).tasks[0].title).toBe('委派任务')
    const note = projectCoordinatorNote(sink, root, cwd, first)
    expect(note).toContain('委派任务')
    expect(note).not.toContain('private-repo')
  })

  it('keeps ordinary slash-separated labels', async () => {
    await delegate('CI/CD for iOS/macOS', true)
    expect(projectChatTasks(sink, root, cwd).tasks[0].title).toBe('CI/CD for iOS/macOS')
  })

  it('redacts private settings before a title reaches clients or the next coordinator', async () => {
    await delegate('Review api_key=fixture_private_setting', true)
    const title = projectChatTasks(sink, root, cwd).tasks[0].title
    expect(title).not.toContain('fixture_private_setting')
    expect(title).toContain('Review')
    const note = projectCoordinatorNote(sink, root, cwd, first)
    expect(note).toContain('Review')
    expect(note).not.toContain('fixture_private_setting')
  })

  it.each(['question', 'message_approval'] as const)('surfaces an older descendant %s before truncating results', async kind => {
    const parent = await delegate('Review waiting')
    const child = await delegate('Scoped child', false, parent.firstRunId, {
      ...caller, hop: 1, sessionKey: parent.childSessionKey, providerSessionKey: 'other-provider'
    })
    if (kind === 'question') {
      command('run.effect_result', { runId: child.firstRunId, step: 'question_opened', questionId: 'answer' })
    } else {
      const payload = {
        action: 'request' as const, runId: child.firstRunId, caller: child.childSessionKey,
        target: root, requestId: randomUUID(), clientId: randomUUID(), providerKey: 'sender',
        message: 'test', mode: 'queue' as const, expiresAt: Date.now() + 60_000
      }
      expect(sink.execute({
        type: 'session_message.approval', commandId: randomUUID(), actor: 'system', scope: 'system',
        at: Date.now(), payload, payloadSha256: sha256Hex(canonicalJson(payload))
      }).kind).toBe('accepted')
    }
    for (let i = 0; i < 16; i++) await delegate('Older ' + i, true)
    command('run.effect_result', { runId: first, step: 'settled' })
    const next = randomUUID()
    start(root, next)
    for (let i = 0; i < 17; i++) await delegate('Newer ' + i, true, next)
    const snapshot = projectChatTasks(sink, root, cwd)
    expect(snapshot.tasks).toHaveLength(32)
    expect(snapshot.tasks[0]).toMatchObject({ taskId: parent.firstRunId, status: 'blocked', blocker: kind })
    expect(projectCoordinatorNote(sink, root, cwd, next)).toContain('Review waiting')
  })

  it('keeps open questions ahead of newer pending items in each bounded snapshot', async () => {
    const blocked = await delegate('Confirm choice')
    command('run.effect_result', { runId: blocked.firstRunId, step: 'question_opened', questionId: 'choice' })
    for (let index = 0; index < 16; index++) await delegate('Older ' + index, true)
    command('run.effect_result', { runId: first, step: 'settled' })
    const next = randomUUID()
    start(root, next)
    for (let index = 0; index < 17; index++) await delegate('Newer ' + index, true, next)
    const snapshot = projectChatTasks(sink, root, cwd)
    expect(snapshot.hasMore).toBe(true)
    expect(snapshot.tasks).toHaveLength(32)
    expect(snapshot.tasks[0]).toMatchObject({ taskId: blocked.firstRunId, blocker: 'question' })
    const note = projectCoordinatorNote(sink, root, cwd, next)
    expect(note).toContain('Confirm choice')
    expect(note).toContain('Newer 16')
    expect(note).not.toContain('Older')
    expect(note).toContain('"hasMore":true')
  })

  it('fills the coordinator budget with actionable decisions before newer revoked work', async () => {
    for (let i = 0; i < 6; i++) {
      const job = await delegate('Pending ' + i)
      command('run.effect_result', { runId: job.firstRunId, step: 'question_opened', questionId: 'q' + i })
    }
    const revoked = await delegate('Removed')
    const nested = await delegate('Descendant', false, revoked.firstRunId, {
      ...caller, hop: 1, sessionKey: revoked.childSessionKey, providerSessionKey: 'nested'
    })
    command('run.effect_result', { runId: nested.firstRunId, step: 'question_opened', questionId: 'child' })
    command('session_message.revoke', { grantId: sink.getRun(revoked.firstRunId)?.grantId })
    const note = projectCoordinatorNote(sink, root, cwd, first)
    expect(note).not.toContain('Removed')
    for (let i = 0; i < 6; i++) expect(note).toContain('Pending ' + i)
    expect(note).toContain('"hasMore":true')
    const full = projectChatTasks(sink, root, cwd)
    expect(full.hasMore).toBe(false)
    expect(full.tasks.at(-1)?.status).toBe('revoked')
  })

  it('respects disabled messaging, a revoked grant and a user takeover without claiming either result', async () => {
    const revoked = await delegate('First')
    const takenOver = await delegate('Second')
    for (const { firstRunId: runId } of [revoked, takenOver]) command('run.effect_result', { runId, step: 'settled' })
    command('session_message.revoke', { grantId: sink.getRun(revoked.firstRunId)?.grantId })
    const userRun = randomUUID()
    start(takenOver.childSessionKey, userRun)
    const snapshot = projectChatTasks(sink, root, cwd)
    expect(snapshot.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ taskId: revoked.firstRunId, status: 'revoked', delivery: 'revoked' }),
      expect.objectContaining({ taskId: takenOver.firstRunId, status: 'taken_over', delivery: 'revoked' })
    ]))
    expect(JSON.stringify(snapshot)).not.toContain(userRun)
    toggleMessaging(sink, Date.now(), root, false)
    expect(projectCoordinatorNote(sink, root, cwd, first)).toBeUndefined()
    expect(sink.listEvents().some(event => event.type === 'delegation.consumed')).toBe(false)
  })

  it('shows previous turns without borrowing their result rights or inventing targets for reservations', async () => {
    const blocked = await delegate('iOS')
    command('run.effect_result', {
      runId: blocked.firstRunId, step: 'question_opened', questionId: 'private-question', questionKind: 'approval'
    })
    const pending = await delegate('Still creating', true)
    command('run.effect_result', { runId: first, step: 'settled' })
    const next = randomUUID()
    start(root, next, 'remote')
    const snapshot = projectChatTasks(sink, root, cwd)
    expect(snapshot.tasks).toMatchObject([
      { taskId: blocked.firstRunId, parentRunId: first, status: 'blocked', blocker: 'approval',
        activeRunId: blocked.firstRunId, conversationId: blocked.childSessionKey },
      { taskId: pending.firstRunId, parentRunId: first, status: 'pending' }
    ])
    expect(snapshot.tasks[1]).not.toHaveProperty('conversationId')
    const note = projectCoordinatorNote(sink, root, cwd, next)
    expect(note).toContain('scry_session_delegate')
    expect(note).toContain('iOS')
    expect(note).toContain('blocked')
    expect(note).not.toContain('private-question')
    expect(note).not.toContain('PRIVATE')
    expect(note).not.toContain(pending.childSessionKey)
    expect(note).not.toContain(first)
    expect(note).not.toContain(blocked.firstRunId)
    expect(readDelegationTask(sink, { caller: { ...caller, runId: next }, taskId: blocked.firstRunId }))
      .toMatchObject({ error: { code: 'target_not_allowed' } })
  })

  it('refuses mismatched lineage and directories, and never coordinates a child or a previous run', async () => {
    const { childSessionKey, firstRunId } = await delegate('Check')
    expect(projectCoordinatorNote(sink, childSessionKey, cwd, firstRunId)).toBeUndefined()
    expect(projectCoordinatorNote(sink, root, cwd, firstRunId)).toBeUndefined()
    expect(projectCoordinatorNote(sink, root, cwd, first)).toBeDefined()
    expect(projectCoordinatorNote(sink, root, join(cwd, 'wrong'), first)).toBeUndefined()
    sink.handle.db.prepare('UPDATE orch_p_session SET cwd = ? WHERE session_key = ?').run('/other', childSessionKey)
    expect(JSON.stringify(projectChatTasks(sink, root, cwd))).not.toContain(childSessionKey)
    sink.handle.db.prepare('UPDATE orch_p_session SET cwd = ?, parent_session_key = ? WHERE session_key = ?')
      .run(cwd, randomUUID(), childSessionKey)
    expect(JSON.stringify(projectChatTasks(sink, root, cwd))).not.toContain(childSessionKey)
    command('run.effect_result', { runId: first, step: 'settled' })
    expect(projectCoordinatorNote(sink, root, cwd, first)).toBeUndefined()
    const wake = randomUUID()
    start(root, wake, 'agent')
    expect(projectCoordinatorNote(sink, root, cwd, wake)).toBeUndefined()
  })
})
