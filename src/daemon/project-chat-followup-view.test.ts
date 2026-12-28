import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../host-runtime/orchestration/orchestrator-commands'
import { projectChatTasks } from './project-chat-tasks'
import { acceptSessionDelegate, completeDelegation, delegationReservation } from './session-delegation'
import { readDelegationTask } from './session-delegation-delivery'

const root = randomUUID()
const first = randomUUID()
const next = randomUUID()
const caller = { sessionKey: root, providerSessionKey: 'test-session', runId: first, hop: 0, grantId: '' }
const provider = 'codex'
let cwd: string
let sink: EventSink
let time = Date.now()
const now = () => ++time
const workspaceKeyFor = () => cwd
const snapshot = () => projectChatTasks(sink, root, cwd)

function command(type: OrchestrationCommand['type'], payload: Record<string, unknown>) {
  const result = sink.execute({
    type, commandId: randomUUID(), actor: 'user:local', scope: 'local', at: now(),
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  } as OrchestrationCommand)
  expect(result.kind).toBe('accepted')
}

function start(runId: string) {
  command('run.submit', {
    provider, profile: null, cwd, sessionKey: root, runId, origin: 'local',
    permissionMode: 'default', claimMode: 'immediate', dispatchImmediately: true
  })
}

async function delegate(title: string, runId: string = first, pending = false) {
  const clientRequestId = randomUUID()
  const result = await acceptSessionDelegate({
    caller: { ...caller, runId }, request: { title, clientRequestId, task: 'private opening' }
  }, { sink, now, workspaceKeyFor })
  expect(result).toMatchObject({ status: 'accepted' })
  const row = delegationReservation(root, clientRequestId)
  if (!pending) {
    const created = await completeDelegation(sink, row.delegationId, { prepareTrustGate: () => {}, workspaceKeyFor })
    expect(created.outcome).toBe('done')
    command('run.effect_result', { runId: row.firstRunId, step: 'admitted_and_dispatched' })
    command('run.effect_result', { runId: row.firstRunId, step: 'settled' })
  }
  return row
}

function follow(thread: ReturnType<typeof delegationReservation>, commandId = 'project-followup:' + sha256Hex(randomUUID())) {
  const grantId = sink.getRun(thread.firstRunId)!.grantId!
  const runId = randomUUID()
  const payload = {
    sessionKey: thread.childSessionKey, runId, provider, profile: null, cwd,
    origin: 'agent', grantId, parentRunId: next, hop: 1, permissionMode: 'default',
    claimMode: 'immediate', promptPreview: 'private follow-up', workspaceKey: cwd
  }
  const result = sink.execute({
    type: 'run.submit', commandId, actor: 'agent:' + caller.providerSessionKey, scope: 'system', at: now(),
    payload, payloadSha256: sha256Hex(canonicalJson(payload)),
    agent: { ...caller, runId: next, grantId, permissionMode: 'default', workspaceKey: cwd }
  } as OrchestrationCommand)
  expect(result).toMatchObject({ kind: 'accepted' })
  command('run.effect_result', { runId, step: 'admitted_and_dispatched' })
  return runId
}

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), 'scry-project-followup-view-'))
  sink = EventSink.open({ userDataDir: cwd })
  command('session.create', { sessionKey: root, conversationId: root, cwd, provider, profile: null })
  start(first)
})

afterEach(() => {
  sink.close()
  rmSync(cwd, { recursive: true, force: true })
})

function advance() {
  command('run.effect_result', { runId: first, step: 'settled' })
  start(next)
}

it('keeps one clickable thread, follows its latest delegated run and never claims the reply on inspection', async () => {
  const thread = await delegate('iOS')
  const other = await delegate('Schedules')
  advance()
  const completed = follow(thread)
  command('run.effect_result', { runId: completed, step: 'settled' })
  expect(readDelegationTask(sink, { caller: { ...caller, runId: next }, taskId: completed })).toMatchObject({ confirmed: true })
  const latest = follow(thread)
  const identity = { taskId: thread.firstRunId, parentRunId: first, conversationId: thread.childSessionKey, title: 'iOS' }
  expect(snapshot().tasks).toMatchObject([
    { ...identity, status: 'waiting', activeRunId: latest },
    { taskId: other.firstRunId, status: 'completed' }
  ])
  expect(snapshot().tasks[0]).not.toHaveProperty('delivery')
  command('run.effect_result', { runId: latest, step: 'failed' })
  const before = sink.listEvents()
  const projected = snapshot()
  expect(projected.tasks[0]).toMatchObject({ ...identity, status: 'failed', delivery: 'pending' })
  expect(projected.tasks[0]).not.toHaveProperty('activeRunId')
  for (const text of [completed, latest, next, 'private']) expect(JSON.stringify(projected)).not.toContain(text)
  expect(sink.listEvents()).toEqual(before)
  expect(readDelegationTask(sink, { caller: { ...caller, runId: next }, taskId: latest })).toMatchObject({ confirmed: true })
  expect(snapshot().tasks[0].delivery).toBe('confirmed')
  expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
})

it('keeps a follow-up decision visible ahead of newer reservations on a full page', async () => {
  const thread = await delegate('Decision')
  advance()
  const runId = follow(thread)
  command('run.effect_result', { runId, step: 'question_opened', questionId: 'private question', questionKind: 'approval' })
  for (let i = 0; i < 17; i++) await delegate('New ' + i, next, true)
  command('run.effect_result', { runId: next, step: 'settled' })
  const third = randomUUID()
  start(third)
  for (let i = 0; i < 17; i++) await delegate('Last ' + i, third, true)
  const page = snapshot()
  expect(page.tasks).toHaveLength(32)
  expect(page.hasMore).toBe(true)
  expect(page.tasks[0]).toMatchObject({
    taskId: thread.firstRunId, parentRunId: first, status: 'blocked', activeRunId: runId, blocker: 'approval'
  })
  expect(JSON.stringify(page)).not.toContain('private question')
})

it('ignores ordinary messages, malformed ids and foreign ownership even with a matching child id', async () => {
  const thread = await delegate('Current')
  advance()
  const previous = follow(thread)
  command('run.effect_result', { runId: previous, step: 'failed' })
  const ordinary = follow(thread, 'session-message:' + root + ':project-followup:' + sha256Hex('fake'))
  command('run.effect_result', { runId: ordinary, step: 'question_opened', questionId: 'unrelated' })
  const unchanged = () => {
    expect(snapshot().tasks).toMatchObject([{ taskId: thread.firstRunId, status: 'failed' }])
    expect(JSON.stringify(snapshot())).not.toContain(ordinary)
  }
  unchanged()
  const db = sink.handle.db
  db.prepare("UPDATE orch_p_run SET intent_command_id='project-followup:bad' WHERE run_id=?").run(ordinary)
  unchanged()
  db.prepare('UPDATE orch_p_run SET intent_command_id=?, parent_run_id=? WHERE run_id=?')
    .run('project-followup:' + sha256Hex('forged'), randomUUID(), ordinary)
  unchanged()
  db.prepare('UPDATE orch_p_run SET parent_run_id=?, grant_id=? WHERE run_id=?').run(next, 'wrong-grant', ordinary)
  unchanged()
  const grant = sink.getRun(thread.firstRunId)!.grantId
  db.prepare('UPDATE orch_p_run SET grant_id=?, profile=? WHERE run_id=?').run(grant, 'foreign', ordinary)
  unchanged()
  db.prepare('UPDATE orch_p_run SET profile=NULL, cwd=? WHERE run_id=?').run('/other', ordinary)
  unchanged()
  db.prepare("UPDATE orch_p_run SET cwd=?, owner_actor='system' WHERE run_id=?").run(cwd, ordinary)
  unchanged()
  // An unrelated parent is ignored. A link directly into the previous task's
  // own subtree contradicts its identity, so even that prior status is unsafe.
  db.prepare("UPDATE orch_p_run SET owner_actor='agent:abc', parent_run_id=? WHERE run_id=?").run(previous, ordinary)
  const conflict = snapshot()
  expect(conflict.tasks).toMatchObject([{ taskId: thread.firstRunId, status: 'unknown' }])
  expect(conflict.tasks[0]).not.toHaveProperty('activeRunId')
  expect(conflict.tasks[0]).not.toHaveProperty('blocker')
  expect(conflict.tasks[0]).not.toHaveProperty('conversationId')
  expect(projectChatTasks(sink, root, '/other').tasks).toEqual([])
})
