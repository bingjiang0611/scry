import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { createRecorderEvidenceFinder } from '../host-runtime/orchestration/recorder-evidence'
import { inspectTask, readResultContent, runRowById } from './session-delegation-model'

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

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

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

function world(): { sink: EventSink; userData: string; root: string } {
  const root = tempDir('scry-delegation-root-')
  const userData = join(root, 'user-data')
  mkdirSync(userData, { recursive: true })
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
  expect(exec(sink, 'session.create', 'sess-a', { sessionKey: CALLER_SESSION, provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
  expect(exec(sink, 'session.create', 'sess-b', { sessionKey: TARGET_SESSION, provider: 'claude', profile: null, cwd: '/w' }).kind).toBe('accepted')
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
  return { sink, userData, root }
}

function submitTask(sink: EventSink, runId: string): void {
  const payload = {
    runId,
    sessionKey: TARGET_SESSION,
    provider: 'claude',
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

function settleWithContentRef(sink: EventSink, runId: string, contentRef: string): void {
  expect(effect(sink, runId, 'settled').kind).toBe('accepted')
  expect(effect(sink, runId, 'finalized', { contentRef }, AT + 1).kind).toBe('accepted')
}

function writeArchive(filePath: string, body: string): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, body, 'utf8')
}

function archiveJson(runId: string, text: string): string {
  return JSON.stringify({ turns: [{ runId, items: [{ stage: 'text', text }] }] })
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

describe('delegation replies stored as recorder bodies', () => {
  it.each(['active', 'unresolved', 'foreign'] as const)('checks background evidence alongside an exact assistant reply (%s)', status => {
    const { sink, userData } = world()
    try {
      const runId = 'task-with-background'
      submitTask(sink, runId)
      const file = join(userData, 'trace-archive-turns-v1', 'claude', 'cwd-' + sha256Hex('/w'),
        'sid-' + sha256Hex('example'), 'turn-' + sha256Hex('run\0' + runId) + '.json')
      const itemOwner = status === 'foreign' ? 'other-run' : runId
      const publish = (items: unknown[]) => writeArchive(file, JSON.stringify({ turns: [{
        runId, done: true, items, turnEvidence: { assistant: {
          status: 'available', quality: 'exact', value: { text: 'exact reply' }
        } }
      }] }))
      publish([
        { runId, kind: 'model', stage: 'text', text: 'intermediate' },
        { runId: itemOwner, stage: 'runtime:background_work', backgroundWork: activeBackgroundWork },
        ...(status === 'active' ? [] : [{ runId: itemOwner, stage: 'runtime:background_unresolved' }])
      ])
      const evidence = createRecorderEvidenceFinder(userData, sink)(runId)
      expect(evidence?.contentRef).toBeTruthy()
      settleWithContentRef(sink, runId, evidence!.contentRef!)
      const inspect = (includeText: boolean) => inspectTask(sink, runRowById(sink, runId)!, { includeText }).view
      for (const includeText of [false, true]) {
        const view = inspect(includeText)
        if (status === 'active') {
          expect(view).toMatchObject({ status: 'waiting', waitingFor: 'background', backgroundActive: 1 })
          expect(view.result).toBeUndefined()
        } else if (status === 'unresolved') {
          expect(view).toMatchObject({ status: 'unknown', result: { outcome: 'unknown', unavailableReason: 'background_unresolved' } })
        } else {
          expect(view).toMatchObject({ status: 'completed', backgroundActive: 0 })
        }
        expect(view.result?.text).toBe(includeText && status !== 'active' ? 'exact reply' : undefined)
      }
      if (status === 'active') {
        rmSync(file)
        expect(inspect(true)).toMatchObject({ status: 'unknown', result: { unavailableReason: 'background_unresolved' } })
        publish([{ runId, stage: 'runtime:background_work', backgroundWork: { ...activeBackgroundWork, tasks: [] } }])
        expect(inspect(true)).toMatchObject({ status: 'completed', result: { text: 'exact reply' } })
      }
    } finally {
      sink.close()
    }
  })

  it.each(['inline', 'external'])('reads a verified %s reply by run and pages without splitting a character', storage => {
    const { sink } = world()
    try {
      const answer = 'a😀' + '界'.repeat(storage === 'external' ? 25000 : 3)
      const body = sink.bodyStore.prepareBody(answer)
      expect(body.storage).toBe(storage)
      submitTask(sink, 'task-1')
      settleWithContentRef(sink, 'task-1', JSON.stringify(body))
      const first = readResultContent(sink, 'task-1', { maxChars: 2 })
      expect(first).toMatchObject({ text: 'a', nextTextOffset: 1, textTruncated: true })
      const next = readResultContent(sink, 'task-1', { textOffset: first.nextTextOffset!, maxChars: 1 })
      expect(next).toMatchObject({ text: '😀', nextTextOffset: 3 })
      const rest = readResultContent(sink, 'task-1', { textOffset: next.nextTextOffset! })
      expect(first.text! + next.text! + rest.text!).toBe(answer)
      expect(rest.nextTextOffset).toBeNull()
      expect(readResultContent(sink, 'task-1', { includeText: false }).text).toBeUndefined()
      expect(readResultContent(sink, 'unrelated').text).toBeUndefined()
    } finally {
      sink.close()
    }
  })

  it('does not turn missing, damaged or redirected references into delegated answers', () => {
    const { sink, root } = world()
    try {
      const valid = sink.bodyStore.prepareBody('EXACT')
      const external = sink.bodyStore.prepareBody('OTHER', true)
      const outside = join(root, 'outside')
      writeFileSync(outside, 'OTHER')
      const leaf = sink.bodyStore.externalPath(external.sha256)
      rmSync(leaf)
      symlinkSync(outside, leaf)
      const bad = [
        { ...valid, bytes: valid.bytes + 1 },
        { ...valid, inline: 'WRONG' },
        { ...valid, storage: 'unknown' },
        { storage: 'inline', sha256: valid.sha256, bytes: valid.bytes },
        { storage: 'external', sha256: valid.sha256, bytes: valid.bytes },
        { ...external, inline: 'OTHER' },
        external
      ]
      for (const [i, value] of bad.entries()) {
        const runId = 'task-bad-' + i
        submitTask(sink, runId)
        settleWithContentRef(sink, runId, JSON.stringify(value))
        const response = readResultContent(sink, runId)
        expect(response.text).toBeUndefined()
        expect(response.unavailableReason).toBeDefined()
      }
    } finally {
      sink.close()
    }
  })
})

describe('delegation result archive path boundary', () => {
  it('reads a nested archive inside canonical userData', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = 'trace-archive-turns-v1/qoder/cwd-1/sid-1/turn-1.json'
      writeArchive(join(userData, relative), archiveJson('task-1', 'INSIDE'))
      settleWithContentRef(sink, 'task-1', relative)
      expect(readResultContent(sink, 'task-1', { maxChars: 100 })).toMatchObject({ text: 'INSIDE' })
      expect(inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true })).toMatchObject({
        view: { status: 'completed', result: { text: 'INSIDE', outcome: 'completed' } }
      })
    } finally {
      sink.close()
    }
  })

  it('rejects an intermediate symlink that escapes userData', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const outside = tempDir('scry-delegation-outside-')
      writeArchive(join(outside, 'turn-1.json'), archiveJson('task-1', 'LEAKED'))
      mkdirSync(join(userData, 'trace-archive-turns-v1'), { recursive: true })
      symlinkSync(outside, join(userData, 'trace-archive-turns-v1', 'link'))
      settleWithContentRef(sink, 'task-1', 'trace-archive-turns-v1/link/turn-1.json')
      const content = readResultContent(sink, 'task-1', { maxChars: 100 })
      expect(content.text).toBeUndefined()
      expect(content.unavailableReason).toBe('result_body_path_rejected')
      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true })
      expect(snapshot.result).toMatchObject({ unavailableReason: 'result_body_path_rejected' })
      expect(snapshot.result?.text).toBeUndefined()
    } finally {
      sink.close()
    }
  })

  it('still rejects a symlinked archive file at the leaf', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const outside = tempDir('scry-delegation-outside-')
      const target = join(outside, 'turn-1.json')
      writeArchive(target, archiveJson('task-1', 'LEAKED'))
      mkdirSync(join(userData, 'trace-archive-turns-v1'), { recursive: true })
      symlinkSync(target, join(userData, 'trace-archive-turns-v1', 'turn-1.json'))
      settleWithContentRef(sink, 'task-1', 'trace-archive-turns-v1/turn-1.json')
      const content = readResultContent(sink, 'task-1', { maxChars: 100 })
      expect(content.text).toBeUndefined()
      expect(content.unavailableReason).toBe('result_body_unavailable')
    } finally {
      sink.close()
    }
  })

  it('reports a missing archive inside userData as unavailable rather than rejected', () => {
    const { sink } = world()
    try {
      submitTask(sink, 'task-1')
      settleWithContentRef(sink, 'task-1', 'trace-archive-turns-v1/missing/turn-1.json')
      const content = readResultContent(sink, 'task-1', { maxChars: 100 })
      expect(content.text).toBeUndefined()
      expect(content.unavailableReason).toBe('result_body_unavailable')
    } finally {
      sink.close()
    }
  })

  it('rejects a traversal contentRef that leaves userData', () => {
    const { sink, root } = world()
    try {
      submitTask(sink, 'task-1')
      writeArchive(join(root, 'outside.json'), archiveJson('task-1', 'LEAKED'))
      settleWithContentRef(sink, 'task-1', '../outside.json')
      const content = readResultContent(sink, 'task-1', { maxChars: 100 })
      expect(content.text).toBeUndefined()
      expect(content.unavailableReason).toBe('result_body_path_rejected')
    } finally {
      sink.close()
    }
  })

  it('does not borrow text or background evidence from unmatched turns in a multi-turn archive', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = 'trace-archive-turns-v1/multi/turn-1.json'
      writeArchive(join(userData, relative), JSON.stringify({
        turns: [
          { runId: 'other-run', items: [{ stage: 'text', text: 'OTHER BODY' }] },
          {
            runId: 'another-run',
            items: [
              { stage: 'runtime:background_work', backgroundWork: activeBackgroundWork },
              { stage: 'text', text: 'LAST BODY' },
              { kind: 'harness', stage: 'runtime:background_unresolved' }
            ]
          }
        ]
      }))
      settleWithContentRef(sink, 'task-1', relative)
      const content = readResultContent(sink, 'task-1', { maxChars: 100 })
      expect(content).toMatchObject({ unavailableReason: 'result_body_unavailable', backgroundActive: 0, backgroundUnresolved: false })
      expect(content.text).toBeUndefined()
      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true })
      expect(snapshot).toMatchObject({ backgroundActive: 0, backgroundLost: false })
      expect(snapshot.view).toMatchObject({
        status: 'completed',
        result: { outcome: 'completed', unavailableReason: 'result_body_unavailable' }
      })
      expect(snapshot.result?.text).toBeUndefined()
    } finally {
      sink.close()
    }
  })

  it('treats a turn without runId as unattributed and returns result_body_unavailable', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = 'trace-archive-turns-v1/no-id/turn-1.json'
      writeArchive(join(userData, relative), JSON.stringify({
        turns: [{ items: [{ stage: 'text', text: 'NO RUN ID' }] }]
      }))
      settleWithContentRef(sink, 'task-1', relative)
      const content = readResultContent(sink, 'task-1', { maxChars: 100 })
      expect(content.text).toBeUndefined()
      expect(content.unavailableReason).toBe('result_body_unavailable')
    } finally {
      sink.close()
    }
  })

  it('reads the matching turn when it is not the last turn', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = 'trace-archive-turns-v1/ordered/turn-1.json'
      writeArchive(join(userData, relative), JSON.stringify({
        turns: [
          { runId: 'task-1', items: [{ stage: 'text', text: 'TARGET BODY' }] },
          {
            runId: 'later-run',
            items: [
              { stage: 'runtime:background_work', backgroundWork: activeBackgroundWork },
              { stage: 'text', text: 'LATER BODY' },
              { kind: 'harness', stage: 'runtime:background_unresolved' }
            ]
          }
        ]
      }))
      settleWithContentRef(sink, 'task-1', relative)
      expect(readResultContent(sink, 'task-1', { maxChars: 100 })).toMatchObject({
        text: 'TARGET BODY',
        backgroundActive: 0,
        backgroundUnresolved: false
      })
    } finally {
      sink.close()
    }
  })

  it('excludes items that explicitly belong to another run inside the matched turn', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = 'trace-archive-turns-v1/mixed-items/turn-1.json'
      writeArchive(join(userData, relative), JSON.stringify({
        turns: [{
          runId: 'task-1',
          items: [
            { runId: 'other-run', stage: 'text', text: 'FOREIGN BODY' },
            { runId: 'task-1', stage: 'text', text: 'OWN BODY' },
            { runId: 'other-run', kind: 'harness', stage: 'runtime:background_unresolved' }
          ]
        }]
      }))
      settleWithContentRef(sink, 'task-1', relative)
      const content = readResultContent(sink, 'task-1', { maxChars: 100 })
      expect(content).toMatchObject({ text: 'OWN BODY', backgroundActive: 0, backgroundUnresolved: false })
      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true })
      expect(snapshot.view).toMatchObject({ status: 'completed', result: { outcome: 'completed' } })
    } finally {
      sink.close()
    }
  })

  it('reports result_body_unavailable for a matched turn whose items field is missing or malformed', () => {
    const { sink, userData } = world()
    try {
      const turns: Array<[string, Record<string, unknown>]> = [
        ['task-missing', { runId: 'task-missing' }],
        ['task-null', { runId: 'task-null', items: null }],
        ['task-object', { runId: 'task-object', items: { stage: 'text', text: 'NOT ARRAY' } }],
        ['task-string', { runId: 'task-string', items: 'NOT ARRAY' }],
        ['task-bad-entries', { runId: 'task-bad-entries', items: [null, 'raw', 1] }]
      ]
      for (const [runId, turn] of turns) {
        submitTask(sink, runId)
        const relative = `trace-archive-turns-v1/malformed/${runId}.json`
        writeArchive(join(userData, relative), JSON.stringify({ turns: [turn] }))
        settleWithContentRef(sink, runId, relative)
        const content = readResultContent(sink, runId, { maxChars: 100 })
        expect(content.text, runId).toBeUndefined()
        expect(content.unavailableReason, runId).toBe('result_body_unavailable')
      }
    } finally {
      sink.close()
    }
  })

  it('keeps an explicit empty items array as an empty body', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = 'trace-archive-turns-v1/empty-items/turn-1.json'
      writeArchive(join(userData, relative), JSON.stringify({
        turns: [{ runId: 'task-1', items: [] }]
      }))
      settleWithContentRef(sink, 'task-1', relative)
      const content = readResultContent(sink, 'task-1', { maxChars: 100 })
      expect(content.text).toBe('')
      expect(content.unavailableReason).toBeUndefined()
      expect(inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true }).result)
        .not.toHaveProperty('unavailableReason')
    } finally {
      sink.close()
    }
  })

  it('reports result_body_unavailable instead of an empty body when the matched turn only has foreign-run items', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = 'trace-archive-turns-v1/all-foreign/turn-1.json'
      writeArchive(join(userData, relative), JSON.stringify({
        turns: [{
          runId: 'task-1',
          items: [
            { runId: 'other-run', stage: 'text', text: 'FOREIGN BODY' },
            { runId: 'another-run', stage: 'runtime:background_work', backgroundWork: activeBackgroundWork },
            { runId: 'another-run', kind: 'harness', stage: 'runtime:background_unresolved' }
          ]
        }]
      }))
      settleWithContentRef(sink, 'task-1', relative)
      const content = readResultContent(sink, 'task-1', { maxChars: 100 })
      expect(content).toMatchObject({ unavailableReason: 'result_body_unavailable', backgroundActive: 0, backgroundUnresolved: false })
      expect(content.text).toBeUndefined()
      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true })
      expect(snapshot.result).toMatchObject({ unavailableReason: 'result_body_unavailable' })
      expect(snapshot.result?.text).toBeUndefined()
    } finally {
      sink.close()
    }
  })

  it('rejects archive shapes that carry no runId turn', () => {
    const { sink, userData } = world()
    try {
      const bodies: Array<[string, string]> = [
        ['task-1', JSON.stringify({ text: 'TOP LEVEL TEXT' })],
        ['task-2', JSON.stringify('PLAIN STRING BODY')],
        ['task-3', JSON.stringify({ storage: 'inline', sha256: '0'.repeat(64), bytes: 6, inline: 'PREPARED' })]
      ]
      for (const [runId, body] of bodies) {
        submitTask(sink, runId)
        const relative = `trace-archive-turns-v1/unattributed/${runId}.json`
        writeArchive(join(userData, relative), body)
        settleWithContentRef(sink, runId, relative)
        const content = readResultContent(sink, runId, { maxChars: 100 })
        expect(content.text, runId).toBeUndefined()
        expect(content.unavailableReason, runId).toBe('result_body_unavailable')
      }
    } finally {
      sink.close()
    }
  })
})
