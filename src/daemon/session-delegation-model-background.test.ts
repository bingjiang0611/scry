import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { inspectTask, runRowById } from './session-delegation-model'
import { QoderBackgroundTasks } from '../main/providers/qoder-messages'
import { observeQoderBackground } from '../main/providers/qoder-background-wake'
import { restartBackgroundNoteKey, storeRestartBackgroundNotes, takeRestartBackgroundNote } from './restart-background-note'

const AT = 1_700_000_000_000
const PEER = `peer:${'b'.repeat(64)}`
const TARGET_SESSION = 'sess-b'
const CALLER_SESSION = 'sess-a'
const CALLER_RUN = 'run-parent'
const GRANT_ID = 'grant:g1'
const WORKSPACE = 'git:/w'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function exec(sink: EventSink, type: string, commandId: string, payload: Record<string, unknown>, at = AT) {
  return sink.execute({
    type,
    commandId,
    actor: PEER,
    scope: 'local',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function effect(sink: EventSink, runId: string, step: string, extra: Record<string, unknown> = {}, at = AT) {
  const payload = {
    runId,
    step,
    ...(step === 'settled' ? { settledAt: at } : {}),
    ...extra
  }
  return sink.execute({
    type: 'run.effect_result',
    commandId: `effect:${runId}:${step}:${at}`,
    actor: 'effect:provider.run.start',
    scope: 'system',
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

function world(provider = 'claude'): { sink: EventSink; userData: string } {
  const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-background-'))
  dirs.push(userData)
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
  expect(exec(sink, 'session.create', 'sess-a', { sessionKey: CALLER_SESSION, provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
  expect(exec(sink, 'session.create', 'sess-b', { sessionKey: TARGET_SESSION, provider, profile: null, cwd: '/w' }).kind).toBe('accepted')
  expect(exec(sink, 'run.submit', 'submit-parent', {
    runId: CALLER_RUN,
    sessionKey: CALLER_SESSION,
    provider: 'claude',
    profile: null,
    cwd: '/w',
    claimMode: 'immediate',
    dispatchImmediately: true,
    permissionMode: 'auto_accept_edits'
  }).kind).toBe('accepted')
  expect(exec(sink, 'session_message.grant', 'g1', {
    grantId: GRANT_ID,
    callerSessionKey: CALLER_SESSION,
    targetSessionKey: TARGET_SESSION
  }).kind).toBe('accepted')
  return { sink, userData }
}

function submitTask(sink: EventSink, runId: string, provider = 'claude'): void {
  const payload = {
    runId,
    sessionKey: TARGET_SESSION,
    provider,
    profile: null,
    cwd: '/w',
    promptPreview: `task ${runId}`,
    claimMode: 'immediate',
    dispatchImmediately: true,
    origin: 'agent',
    parentRunId: CALLER_RUN,
    permissionMode: 'auto_accept_edits',
    hop: 1,
    grantId: GRANT_ID,
    workspaceKey: WORKSPACE
  }
  expect(sink.execute({
    type: 'run.submit',
    commandId: `task:${runId}`,
    actor: PEER,
    scope: 'local',
    at: AT,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never).kind).toBe('accepted')
}

function settleWithArchive(sink: EventSink, userData: string, runId: string, items: readonly Record<string, unknown>[]): void {
  const relative = `trace-archive-turns-v1/${runId}.json`
  const file = join(userData, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ turns: [{ runId, items }] }), 'utf8')
  expect(effect(sink, runId, 'settled').kind).toBe('accepted')
  expect(effect(sink, runId, 'finalized', { contentRef: relative }, AT + 1).kind).toBe('accepted')
}

const activeBackgroundWork = {
  providerId: 'qoder',
  phase: 'working',
  quiet: false,
  lastEventAt: 1,
  tasks: [{ taskId: 'bg-1', toolUseId: 't1', tool: 'Agent', description: 'background child', observedAt: 1, state: 'running' }],
  coverage: 'partial',
  taskStop: 'unavailable'
}

const unresolvedItem = {
  id: 'e-unresolved',
  runId: 'task-1',
  kind: 'harness',
  stage: 'runtime:background_unresolved',
  text: '后台任务未返回终态',
  runtimeMetadata: { source: 'qoder_transport_ended', pendingTaskIds: ['bg-1'] }
}

describe('delegation background-loss evidence', () => {
  it('keeps the Qoder answer when its session reader receives a later background completion', () => {
    const { sink, userData } = world('qoder')
    try {
      const runId = 'task-1'
      submitTask(sink, runId, 'qoder')
      const tasks = new QoderBackgroundTasks()
      tasks.observe({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'bash', name: 'Bash', input: {} }] } })
      tasks.observe({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'bash' }] },
        tool_use_result: { kind: 'backgrounded', taskId: 'bg-1' } })
      expect(tasks.pending).toBe(true)
      let receive: (message: Record<string, unknown>) => void = () => {}
      const wakes: string[][] = []
      const watch = observeQoderBackground({
        tasks, taskIds: ['bg-1'], onWake: item => wakes.push(item.taskIds),
        subscribe: listener => { receive = listener; return () => { receive = () => {} } }
      })
      settleWithArchive(sink, userData, runId, [
        { runId, stage: 'text', text: 'answer' },
        { runId, stage: 'runtime:background_followup', runtimeMetadata: { source: 'qoder_answer_settled', pendingTaskIds: ['bg-1'] } },
        { runId, stage: 'runtime:background_work', backgroundWork: { ...activeBackgroundWork, phase: 'inactive',
          tasks: tasks.tasks.map(task => ({ ...task, status: 'unconfirmed' })) } }
      ])
      receive({ type: 'system', subtype: 'task_notification', task_id: 'bg-1', status: 'completed' })
      expect(wakes).toEqual([['bg-1']])
      watch.stop()
      const snapshot = inspectTask(sink, runRowById(sink, runId)!, { includeText: true })
      expect(snapshot.backgroundLost).toBe(false)
      expect(snapshot.view).toMatchObject({ status: 'completed', result: { outcome: 'completed', text: 'answer' } })
      expect(snapshot.result?.unavailableReason).toBeUndefined()
    } finally {
      sink.close()
    }
  })

  it('reports unresolved background work as unknown from the run archive alone', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      settleWithArchive(sink, userData, 'task-1', [
        { stage: 'text', text: 'partial answer' },
        { stage: 'runtime:background_work', backgroundWork: activeBackgroundWork },
        unresolvedItem
      ])
      expect(sink.handle.db.prepare('SELECT 1 FROM orch_meta WHERE key = ?').get(restartBackgroundNoteKey(TARGET_SESSION))).toBeUndefined()
      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true })
      expect(snapshot).toMatchObject({ backgroundActive: 1, backgroundLost: true })
      expect(snapshot.view).toMatchObject({
        status: 'unknown',
        result: { outcome: 'unknown', unavailableReason: 'background_unresolved' }
      })
    } finally {
      sink.close()
    }
  })

  it('keeps reporting unknown after the one-shot session note was consumed', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      settleWithArchive(sink, userData, 'task-1', [unresolvedItem])
      storeRestartBackgroundNotes(sink.handle.db, [{ sessionKey: TARGET_SESSION }])
      const note = takeRestartBackgroundNote(sink.handle.db, TARGET_SESSION)
      expect(note).toContain('结果未知')
      expect(note).not.toContain('bg-1')
      const archive = JSON.parse(readFileSync(join(userData, 'trace-archive-turns-v1/task-1.json'), 'utf8'))
      expect(archive.turns[0].items[0].runtimeMetadata.pendingTaskIds).toEqual(['bg-1'])
      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!)
      expect(snapshot.view).toMatchObject({
        status: 'unknown',
        result: { outcome: 'unknown', unavailableReason: 'background_unresolved' }
      })
    } finally {
      sink.close()
    }
  })

  it('does not mark a later run as lost because the session holds an earlier restart note', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      settleWithArchive(sink, userData, 'task-1', [
        { stage: 'runtime:background_work', backgroundWork: activeBackgroundWork },
        { stage: 'text', text: 'watching background child' }
      ])
      storeRestartBackgroundNotes(sink.handle.db, [{ sessionKey: TARGET_SESSION }])
      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true })
      expect(snapshot).toMatchObject({ backgroundActive: 1, backgroundLost: false })
      expect(snapshot.view).toMatchObject({ status: 'waiting', waitingFor: 'background' })
      expect(sink.handle.db.prepare('SELECT 1 FROM orch_meta WHERE key = ?').get(restartBackgroundNoteKey(TARGET_SESSION))).toBeTruthy()
    } finally {
      sink.close()
    }
  })

  it('keeps a clean settled run completed', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      settleWithArchive(sink, userData, 'task-1', [{ stage: 'text', text: 'done' }])
      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true })
      expect(snapshot).toMatchObject({ backgroundActive: 0, backgroundLost: false })
      expect(snapshot.view).toMatchObject({ status: 'completed', result: { outcome: 'completed' } })
    } finally {
      sink.close()
    }
  })
})
