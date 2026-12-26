import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { normalizeSdkMessage } from '../main/normalize'
import { appendCoalescedTrace } from '../main/live-trace'
import { buildTraceArchiveTurn } from '../main/bootstrap/archive'
import { traceArchiveTurnPath, upsertTraceArchiveTurn } from '../main/transcript-archive'
import type { TraceEvent } from '../shared/trace'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { inspectTask, readResultContent, runRowById } from './session-delegation-model'

const AT = 1_700_000_000_000
const PEER = `peer:${'b'.repeat(64)}`
const CALLER_SESSION = 'sess-a'
const TARGET_SESSION = 'sess-b'
const GRANDCHILD_SESSION = 'sess-c'
const CALLER_RUN = 'run-parent'
const GRANT_ID = 'grant:g1'
const GRANDCHILD_GRANT_ID = 'grant:g2'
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

function world(): { sink: EventSink; userData: string } {
  const userData = mkdtempSync(join(tmpdir(), 'scry-delegation-result-'))
  dirs.push(userData)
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
  return { sink, userData }
}

function submitTask(sink: EventSink, runId: string, at = AT): void {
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
    at,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as never).kind).toBe('accepted')
}

function submitGrandchildTask(sink: EventSink, runId: string, parentRunId: string, at: number): void {
  expect(exec(sink, 'session.create', 'sess-c', {
    sessionKey: GRANDCHILD_SESSION, provider: 'claude', profile: null, cwd: '/w'
  }, at).kind).toBe('accepted')
  expect(exec(sink, 'session_message.grant', 'g2', {
    grantId: GRANDCHILD_GRANT_ID,
    callerSessionKey: TARGET_SESSION,
    targetSessionKey: GRANDCHILD_SESSION
  }, at + 1).kind).toBe('accepted')
  const payload = {
    runId,
    sessionKey: GRANDCHILD_SESSION,
    provider: 'claude',
    profile: null,
    cwd: '/w',
    promptPreview: `task ${runId}`,
    claimMode: 'immediate',
    dispatchImmediately: true,
    origin: 'agent',
    parentRunId,
    permissionMode: 'auto_accept_edits',
    hop: 2,
    grantId: GRANDCHILD_GRANT_ID,
    workspaceKey: WORKSPACE
  }
  expect(sink.execute({
    type: 'run.submit',
    commandId: `task:${runId}`,
    actor: 'agent:psess-b',
    scope: 'system',
    at: at + 2,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload)),
    agent: {
      sessionKey: TARGET_SESSION,
      providerSessionKey: 'psess-b',
      runId: parentRunId,
      hop: 1,
      grantId: GRANDCHILD_GRANT_ID,
      permissionMode: 'auto_accept_edits',
      workspaceKey: WORKSPACE
    }
  } as never).kind).toBe('accepted')
}

function writeArchive(userData: string, runId: string, items: readonly Record<string, unknown>[]): string {
  const relative = `trace-archive-turns-v1/${runId}.json`
  const file = join(userData, relative)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ turns: [{ runId, items }] }), 'utf8')
  return relative
}

function modelText(runId: string, text: string): Record<string, unknown> {
  return { id: `${runId}-text`, runId, kind: 'model', stage: 'text', text }
}

function taskWithArchive(items: readonly Record<string, unknown>[]): { sink: EventSink; userData: string } {
  const { sink, userData } = world()
  submitTask(sink, 'task-1')
  const relative = writeArchive(userData, 'task-1', items)
  expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
  expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')
  return { sink, userData }
}

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function collectResultPages(sink: EventSink, runId: string, maxChars: number, startOffset = 0): string[] {
  const pages: string[] = []
  let offset = startOffset
  for (let count = 0; count < 1000; count += 1) {
    const page = readResultContent(sink, runId, { maxChars, textOffset: offset })
    const text = page.text ?? ''
    expect(text.length, `page at offset ${offset} must not be empty`).toBeGreaterThan(0)
    expect(hasLoneSurrogate(text), `page at offset ${offset} split a surrogate pair`).toBe(false)
    pages.push(text)
    if (page.nextTextOffset === null || page.nextTextOffset === undefined) return pages
    expect(page.nextTextOffset, `cursor must advance from ${offset}`).toBeGreaterThan(offset)
    offset = page.nextTextOffset
  }
  throw new Error('result pagination did not terminate')
}

describe('delegation result attribution', () => {
  it("keeps a task's own result when a descendant delegation settles later", () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [modelText('task-1', 'TASK-ONE-BODY')])
      submitGrandchildTask(sink, 'task-grandchild', 'task-1', AT + 1)
      expect(effect(sink, 'task-1', 'settled', {}, AT + 4).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 5).kind).toBe('accepted')
      expect(effect(sink, 'task-grandchild', 'failed', {}, AT + 7).kind).toBe('accepted')

      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true })
      expect(snapshot.view).toMatchObject({
        status: 'completed',
        result: { runId: 'task-1', outcome: 'completed', text: 'TASK-ONE-BODY' }
      })
      expect(snapshot.resultKey).toMatch(/^result:task-1@/)
      expect(snapshot.resultRunId).toBe('task-1')
    } finally {
      sink.close()
    }
  })
})

describe('delegation result text extraction', () => {
  it('keeps a long streamed body intact across stale snapshots, pagination and status-only reads', () => {
    const chars = Array.from({ length: 8000 }, (_, i) => String.fromCharCode(97 + i % 26))
    const text = chars.join('')
    const { sink } = taskWithArchive([
      ...chars.map((part) => ({ kind: 'model', stage: 'text_delta', messageId: 'm1', text: part })),
      { kind: 'model', stage: 'text', messageId: 'm1', text },
      { kind: 'model', stage: 'text', messageId: 'm1', text: text.slice(0, 2048) },
      { kind: 'model', stage: 'text_delta', messageId: 'm1', text: '尾' }
    ])
    try {
      expect(readResultContent(sink, 'task-1', { includeText: false })).toEqual({
        backgroundActive: 0, backgroundUnresolved: false
      })
      expect(readResultContent(sink, 'task-1', { maxChars: 8000 })).toMatchObject({
        text, textTruncated: true, nextTextOffset: 8000
      })
      expect(readResultContent(sink, 'task-1', { textOffset: 8000 })).toMatchObject({
        text: '尾', textTruncated: false, nextTextOffset: null
      })
    } finally { sink.close() }
  })

  it('separates anonymous provider text when tool or thinking events intervene', () => {
    const { sink } = taskWithArchive([
      { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'Checking' },
      {
        id: 'e2', runId: 'task-1', kind: 'tool', stage: 'tool_use', toolUseId: 'call-1',
        tool: 'read_file', name: 'read_file'
      },
      { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'Done' },
      { id: 'e4', runId: 'task-1', kind: 'harness', stage: 'runtime:llm_stream_end' },
      { id: 'e5', runId: 'task-1', kind: 'model', stage: 'thinking', text: 'PLAN' },
      { id: 'e6', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'Finished' }
    ])
    try {
      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({
        text: 'Checking\n\nDone\n\nFinished'
      })
    } finally {
      sink.close()
    }
  })

  it('groups anonymous and identified answers separately without dropping repeated answers', () => {
    const { sink } = taskWithArchive([
      { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'OK' },
      { id: 'e2', runId: 'task-1', kind: 'tool', stage: 'tool_use', toolUseId: 'call-1', tool: 'shell', name: 'shell' },
      { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'OK' },
      { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'OK', messageId: 'msg-pi' },
      {
        id: 'e5', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'OK',
        runtimeMetadata: { codexItemId: 'agent-message-1' }
      },
      { id: 'e6', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'OK' }
    ])
    try {
      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({
        text: 'OK\n\nOK\n\nOK\n\nOK\n\nOK'
      })
    } finally {
      sink.close()
    }
  })

  it('does not duplicate a legacy final snapshot that repeats streamed deltas', () => {
    const { sink } = taskWithArchive([
      { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'hello', messageId: 'msg-1' },
      { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', text: 'hello', messageId: 'msg-1' },
      { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'world' },
      { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', text: 'world' }
    ])
    try {
      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'hello\n\nworld' })
    } finally {
      sink.close()
    }
  })

  it('keeps distinct repeated messages and further deltas after skipping a repeated snapshot', () => {
    const { sink } = taskWithArchive([
      { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'hello', messageId: 'msg-1' },
      { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', text: 'hello', messageId: 'msg-1' },
      { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text_delta', text: ' world', messageId: 'msg-1' },
      { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', text: 'hello', messageId: 'msg-2' }
    ])
    try {
      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({
        text: 'hello world\n\nhello'
      })
    } finally {
      sink.close()
    }
  })

  it('keeps a repeated streamed prefix snapshot from duplicating the streamed answer', () => {
    const { sink } = taskWithArchive([
      { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'Hel' },
      { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'lo' },
      { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'Hel' }
    ])
    try {
      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'Hello' })
    } finally {
      sink.close()
    }
  })

  it('replaces cumulative snapshots of one streamed message instead of concatenating both', () => {
    const { sink } = taskWithArchive([
      { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'Hel' },
      { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'Hello' },
      { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'Hello world' }
    ])
    try {
      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'Hello world' })
    } finally {
      sink.close()
    }
  })

  it('keeps separate text blocks of one unstreamed message when one is a prefix of the next', () => {
    const { sink } = taskWithArchive([
      { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'A' },
      { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'AB' }
    ])
    try {
      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'AAB' })
    } finally {
      sink.close()
    }
  })

  it('appends non-prefix remains and keeps repeated legitimate text blocks', () => {
    const { sink } = taskWithArchive([
      { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'Hel' },
      { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'lo world' },
      { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm2', text: 'OK' },
      { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm2', text: 'OK' }
    ])
    try {
      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'Hello world\n\nOKOK' })
    } finally {
      sink.close()
    }
  })

  it('does not restore a superseded cumulative prefix after a retract', () => {
    const { sink } = taskWithArchive([
      { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'Hel' },
      { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'Hello' },
      {
        id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: '',
        runtimeMetadata: { source: 'opencode_message_part_removed', replacesStreamedText: true }
      },
      { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'Hel' }
    ])
    try {
      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: '' })
    } finally {
      sink.close()
    }
  })

  it('writes stale and cumulative snapshots through the production archive path without duplicating them', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const items: TraceEvent[] = []
      let sequence = 0
      const ctx = {
        runId: 'task-1', cwd: '/w',
        newId: () => `ev-${++sequence}`, now: () => '2026-01-01T00:00:00.000Z'
      }
      const emit = (raw: Record<string, unknown>): void => {
        for (const event of normalizeSdkMessage(raw, ctx)) appendCoalescedTrace(items, event)
      }
      emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } })
      emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } })
      emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } } })
      emit({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Hel' }] } })
      emit({ type: 'stream_event', event: { type: 'message_stop' } })
      emit({ type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: 'A' }, { type: 'text', text: 'AB' }] } })
      emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm3' } } })
      emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hel' } } })
      emit({ type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: 'Hello' }] } })
      emit({ type: 'stream_event', event: { type: 'message_stop' } })
      const { turn } = buildTraceArchiveTurn({
        agentProfileId: null, providerId: 'claude', runtimeProvider: 'claude_sdk',
        cwd: '/w', sessionId: 'sess-b', runId: 'task-1', userText: 'task task-1',
        items, done: true, status: 'completed'
      })
      expect(upsertTraceArchiveTurn({
        userDataDir: userData, cwd: '/w', sessionId: 'sess-b', providerId: 'claude', runtimeProvider: 'claude_sdk', turn
      })).toBe(true)
      const contentRef = relative(userData, traceArchiveTurnPath(userData, '/w', 'sess-b', 'claude', { runId: 'task-1' }))
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'Hello\n\nAAB\n\nHello' })
    } finally {
      sink.close()
    }
  })

  it('does not restore retracted text from a stale snapshot after a clear', () => {
    const { sink } = taskWithArchive([
      { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'RETRACTED', messageId: 'msg-1' },
      {
        id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', text: '', messageId: 'msg-1',
        runtimeMetadata: { source: 'opencode_message_part_removed', replacesStreamedText: true }
      },
      { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', text: 'RETRACTED', messageId: 'msg-1' }
    ])
    try {
      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: '' })
    } finally {
      sink.close()
    }
  })

  it('keeps an authoritative post-clear response whose text repeats the retracted draft', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'OK' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'KEEP' },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: '',
          runtimeMetadata: { source: 'opencode_message_part_removed', replacesStreamedText: true }
        },
        {
          id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'OK',
          runtimeMetadata: { source: 'opencode_response_parts' }
        }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'OK\n\nKEEP' })
    } finally {
      sink.close()
    }
  })

  it('keeps one authoritative post-clear response on replay and ignores a later unlabeled stale snapshot', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'OK' },
        {
          id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: '',
          runtimeMetadata: { source: 'opencode_message_part_removed', replacesStreamedText: true }
        },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'OK',
          runtimeMetadata: { source: 'opencode_response_parts' }
        },
        {
          id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'OK',
          runtimeMetadata: { source: 'opencode_response_parts' }
        },
        { id: 'e5', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'OK' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'OK' })
    } finally {
      sink.close()
    }
  })

  it('uses visible model text, honors streamed-text replacement and excludes subagent or tool text', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'DRAFT ' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'ONLY' },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'FINAL ANSWER',
          runtimeMetadata: { replacesStreamedText: true }
        },
        { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', agentId: 'sub-1', text: 'SUBAGENT LEAK' },
        { id: 'e5', runId: 'task-1', kind: 'model', stage: 'text', parentToolUseId: 'toolu_1', text: 'TOOL ANSWER LEAK' },
        { id: 'e6', runId: 'task-1', kind: 'tool', stage: 'text', text: 'TOOL LEAK' },
        { id: 'e7', runId: 'task-1', kind: 'model', stage: 'thinking', text: 'REASONING' },
        { id: 'e8', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm2', text: ' TAIL' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'FINAL ANSWER\n\n TAIL' })
    } finally {
      sink.close()
    }
  })

  it('replaces only the matching message and keeps earlier messages in place', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'ALPHA' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'BET' },
        { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'A-DRAFT' },
        {
          id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm2', text: 'BETA-FINAL',
          runtimeMetadata: { replacesStreamedText: true }
        }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'ALPHA\n\nBETA-FINAL' })
    } finally {
      sink.close()
    }
  })

  it('separates distinct assistant messages with a blank line while joining deltas within one message', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'Checking' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: ' the file' },
        { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'Done' },
        { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: '.' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'Checking the file\n\nDone.' })
    } finally {
      sink.close()
    }
  })

  it('retracts streamed text when a message is cleared without removing other messages', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'STALE-DRAFT' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'KEEP-ME' },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: '',
          runtimeMetadata: { source: 'opencode_message_removed', replacesStreamedText: true }
        }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'KEEP-ME' })
    } finally {
      sink.close()
    }
  })

  it('yields no body text when the only streamed message is cleared', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'STALE-DRAFT' },
        {
          id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: '',
          runtimeMetadata: { source: 'opencode_message_part_removed', replacesStreamedText: true }
        }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: '' })
    } finally {
      sink.close()
    }
  })

  it('applies a retry replacement to a cleared message in its original position', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'STALE' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'KEEP' },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: '',
          runtimeMetadata: { source: 'opencode_message_removed', replacesStreamedText: true }
        },
        {
          id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'RETRY',
          runtimeMetadata: { source: 'opencode_retry_text', replacesStreamedText: true, genuineStreamDelta: 'RETRY' }
        }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'RETRY\n\nKEEP' })
    } finally {
      sink.close()
    }
  })

  it('replaces an earlier message in place when authoritative text arrives after a later message', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'A-DRAFT' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'B-DRAFT' },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'A-FINAL',
          runtimeMetadata: { source: 'opencode_response_parts', replacesStreamedText: true }
        },
        {
          id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm2', text: 'B-FINAL',
          runtimeMetadata: { source: 'opencode_response_parts', replacesStreamedText: true }
        }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'A-FINAL\n\nB-FINAL' })
    } finally {
      sink.close()
    }
  })

  it('keeps interleaved deltas with their own message across replacements and clears', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'A-DRAFT' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'B' },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'A-FINAL',
          runtimeMetadata: { source: 'opencode_response_parts', replacesStreamedText: true }
        },
        { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: '-MORE' },
        { id: 'e5', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm3', text: 'C-DRAFT' },
        {
          id: 'e6', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm3', text: '',
          runtimeMetadata: { source: 'opencode_message_removed', replacesStreamedText: true }
        },
        { id: 'e7', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: '-END' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'A-FINAL\n\nB-MORE-END' })
    } finally {
      sink.close()
    }
  })

  it('concatenates resumed deltas by message identity instead of interleaving separate groups', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'a' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'b' },
        { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'c' },
        { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'd' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'ac\n\nbd' })
    } finally {
      sink.close()
    }
  })

  it('starts a new group for a resumed anonymous stream after another message', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text', text: 'ANON-' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', text: 'A' },
        { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'MIDDLE' },
        { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', text: 'ANON-B' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'ANON-A\n\nMIDDLE\n\nANON-B' })
    } finally {
      sink.close()
    }
  })

  it('groups codex deltas by codexItemId while interleaving distinct items', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        {
          id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'FIRST-',
          runtimeMetadata: { codexItemId: 'cx-1' }
        },
        {
          id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'SECOND',
          runtimeMetadata: { codexItemId: 'cx-2' }
        },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text_delta', text: 'A',
          runtimeMetadata: { codexItemId: 'cx-1' }
        },
        {
          id: 'e4', runId: 'task-1', kind: 'model', stage: 'text_delta', text: '-TAIL',
          runtimeMetadata: { codexItemId: 'cx-2' }
        }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'FIRST-A\n\nSECOND-TAIL' })
    } finally {
      sink.close()
    }
  })

  it('does not restore retracted stream text when its message resumes later', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'RETRACTED' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'KEEP' },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: '',
          runtimeMetadata: { source: 'opencode_message_part_removed', replacesStreamedText: true }
        },
        { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'NEW' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'NEW\n\nKEEP' })
    } finally {
      sink.close()
    }
  })

  it('does not duplicate a legacy final snapshot repeating the full message after a replacement and delta', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'DRAFT' },
        {
          id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'FINAL',
          runtimeMetadata: { source: 'opencode_response_parts', replacesStreamedText: true }
        },
        { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: ' tail' },
        { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'FINAL tail' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'FINAL tail' })
    } finally {
      sink.close()
    }
  })

  it('retracts text appended after a replacement before a second authoritative replacement', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'DRAFT' },
        {
          id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'FINAL',
          runtimeMetadata: { source: 'opencode_response_parts', replacesStreamedText: true }
        },
        { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: ' tail' },
        {
          id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'CORRECTED',
          runtimeMetadata: { source: 'opencode_response_parts', replacesStreamedText: true }
        },
        { id: 'e5', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'FINAL tail' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'CORRECTED' })
    } finally {
      sink.close()
    }
  })

  it('retracts earlier plain text and deltas when an authoritative replacement arrives', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'A' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'B' },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'C',
          runtimeMetadata: { source: 'opencode_response_parts', replacesStreamedText: true }
        },
        { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'A' },
        { id: 'e5', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'AB' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'C' })
    } finally {
      sink.close()
    }
  })

  it('retracts each prior plain text part of a message when a replacement arrives', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'A' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'B' },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'C',
          runtimeMetadata: { source: 'opencode_response_parts', replacesStreamedText: true }
        },
        { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'A' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'C' })
    } finally {
      sink.close()
    }
  })

  it('keeps repeated plain text parts within one message and other messages sharing retracted text', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'OK' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'OK' },
        { id: 'e3', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm2', text: 'WITHHELD' },
        { id: 'e4', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm3', text: 'WITHHELD' },
        {
          id: 'e5', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm2', text: '',
          runtimeMetadata: { source: 'opencode_message_part_removed', replacesStreamedText: true }
        }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'OKOK\n\nWITHHELD' })
    } finally {
      sink.close()
    }
  })

  it('falls back to a successful harness result when streamed text was cleared', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'DRAFT' },
        {
          id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: '',
          runtimeMetadata: { source: 'opencode_message_removed', replacesStreamedText: true }
        },
        { id: 'e3', runId: 'task-1', kind: 'harness', stage: 'result', isError: false, text: 'HARNESS RESULT' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'HARNESS RESULT' })
    } finally {
      sink.close()
    }
  })

  it('keeps surviving model text instead of adding a harness result', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: 'LIVE MODEL' },
        { id: 'e2', runId: 'task-1', kind: 'harness', stage: 'result', isError: false, text: 'HARNESS RESULT' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'LIVE MODEL' })
    } finally {
      sink.close()
    }
  })

  it('does not fall back to an error harness result after a clear', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'DRAFT' },
        {
          id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: '',
          runtimeMetadata: { source: 'opencode_message_removed', replacesStreamedText: true }
        },
        { id: 'e3', runId: 'task-1', kind: 'harness', stage: 'result', isError: true, text: 'ERROR RESULT' }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: '' })
    } finally {
      sink.close()
    }
  })

  it('does not treat plain empty text or subagent replacements as clear events', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [
        { id: 'e1', runId: 'task-1', kind: 'model', stage: 'text_delta', messageId: 'm1', text: 'PRIMARY' },
        { id: 'e2', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: '' },
        {
          id: 'e3', runId: 'task-1', kind: 'model', stage: 'text', messageId: 'm1', text: '', agentId: 'sub-1',
          runtimeMetadata: { source: 'opencode_message_removed', replacesStreamedText: true }
        }
      ])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 1000 })).toMatchObject({ text: 'PRIMARY' })
    } finally {
      sink.close()
    }
  })
})

describe('delegation result completeness', () => {
  it('marks a hard body limit as truncated even when the returned page ends at the cap', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const body = `${'a'.repeat(200_000)}TAIL`
      const relative = writeArchive(userData, 'task-1', [modelText('task-1', body)])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      const content = readResultContent(sink, 'task-1', { maxChars: 200_000 })
      expect(content.text).toHaveLength(200_000)
      expect(content).toMatchObject({ textTruncated: true, nextTextOffset: null })

      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true, maxChars: 200_000 })
      expect(snapshot.result).toMatchObject({ textTruncated: true, nextTextOffset: null })
      expect(snapshot.result?.text).toHaveLength(200_000)
    } finally {
      sink.close()
    }
  })

  it('backs off one code unit when the hard body limit would split a surrogate pair', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const body = `${'a'.repeat(199_999)}😀TAIL`
      const relative = writeArchive(userData, 'task-1', [modelText('task-1', body)])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      const content = readResultContent(sink, 'task-1', { maxChars: 200_000 })
      expect(content.text).toBe('a'.repeat(199_999))
      expect(content).toMatchObject({ textTruncated: true, nextTextOffset: null })
    } finally {
      sink.close()
    }
  })

  it('pages result text without splitting surrogate pairs or stalling', () => {
    const { sink, userData } = taskWithArchive([modelText('task-1', 'abc😀def')])
    try {
      for (const [body, maxChars, expected] of [
        ['abc😀def', 4, ['abc', '😀de', 'f']],
        ['😀😀', 1, ['😀', '😀']],
        ['a😀b', 1, ['a', '😀', 'b']],
        ['ab😀', 2, ['ab', '😀']]
      ] as const) {
        writeArchive(userData, 'task-1', [modelText('task-1', body)])
        const pages = collectResultPages(sink, 'task-1', maxChars)
        expect(pages).toEqual([...expected])
        expect(pages.join('')).toBe(body)
      }
    } finally {
      sink.close()
    }
  })

  it('keeps inspectTask pages well-formed and recovers a cursor inside a surrogate pair', () => {
    const { sink } = taskWithArchive([modelText('task-1', 'abc😀def')])
    try {
      const row = runRowById(sink, 'task-1')!
      expect(inspectTask(sink, row, { includeText: true, maxChars: 4 }).result).toMatchObject({
        text: 'abc', nextTextOffset: 3, textTruncated: true
      })
      expect(inspectTask(sink, row, { includeText: true, maxChars: 4, textOffset: 3 }).result).toMatchObject({
        text: '😀de', nextTextOffset: 7, textTruncated: true
      })
      expect(inspectTask(sink, row, { includeText: true, maxChars: 4, textOffset: 7 }).result).toMatchObject({
        text: 'f', nextTextOffset: null, textTruncated: false
      })
      expect(inspectTask(sink, row, { includeText: true, maxChars: 1, textOffset: 4 }).result).toMatchObject({
        text: 'd', nextTextOffset: 6
      })
      expect(collectResultPages(sink, 'task-1', 1, 4)).toEqual(['d', 'e', 'f'])
    } finally {
      sink.close()
    }
  })

  it('does not report a cancelled task result as pending delivery', () => {
    const { sink } = world()
    try {
      submitTask(sink, 'task-1')
      expect(effect(sink, 'task-1', 'cancelled', {}, AT + 1).kind).toBe('accepted')
      const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { now: AT + 2 })
      expect(snapshot.view.status).toBe('stopped')
      expect(snapshot.view.result).toBeUndefined()
      expect(snapshot.result).toBeUndefined()
    } finally {
      sink.close()
    }
  })

  it('keeps a body below the hard limit complete at its end', () => {
    const { sink, userData } = world()
    try {
      submitTask(sink, 'task-1')
      const relative = writeArchive(userData, 'task-1', [modelText('task-1', 'SMALL BODY')])
      expect(effect(sink, 'task-1', 'settled', {}, AT + 1).kind).toBe('accepted')
      expect(effect(sink, 'task-1', 'finalized', { contentRef: relative }, AT + 2).kind).toBe('accepted')

      expect(readResultContent(sink, 'task-1', { maxChars: 100 })).toMatchObject({
        text: 'SMALL BODY', textTruncated: false, nextTextOffset: null
      })
    } finally {
      sink.close()
    }
  })
})

describe('delegation result archive metadata failures', () => {
  const malformedBackgroundWorks = [
    {},
    { providerId: 'pi', phase: 'working' },
    { providerId: 'qoder', phase: 'working', tasks: [null] }
  ]

  it('withholds visible text and background evidence when owned background metadata is malformed', () => {
    const { sink, userData } = taskWithArchive([])
    try {
      for (const backgroundWork of malformedBackgroundWorks) {
        writeArchive(userData, 'task-1', [
          modelText('task-1', 'EXTRACTED TEXT'),
          { id: 'bg-1', runId: 'task-1', kind: 'harness', stage: 'runtime:background_work', backgroundWork },
          { id: 'u-1', runId: 'task-1', kind: 'harness', stage: 'runtime:background_unresolved' }
        ])
        const content = readResultContent(sink, 'task-1', { maxChars: 100 })
        expect(content, JSON.stringify(backgroundWork)).toMatchObject({
          unavailableReason: 'result_body_unavailable', backgroundActive: 0, backgroundUnresolved: false
        })
        expect(content.text).toBeUndefined()
        const snapshot = inspectTask(sink, runRowById(sink, 'task-1')!, { includeText: true })
        expect(snapshot).toMatchObject({ backgroundActive: 0, backgroundLost: false })
        expect(snapshot.view).toMatchObject({
          status: 'completed', result: { outcome: 'completed', unavailableReason: 'result_body_unavailable' }
        })
        expect(snapshot.result?.text).toBeUndefined()
      }
    } finally {
      sink.close()
    }
  })

  it('keeps multi-block own text when malformed background metadata belongs to another run', () => {
    const { sink } = taskWithArchive([
      { ...modelText('task-1', 'OWN ONE'), messageId: 'm1' },
      { ...modelText('task-1', 'OWN TWO'), messageId: 'm2' },
      { id: 'foreign-bg', runId: 'other-run', kind: 'harness', stage: 'runtime:background_work', backgroundWork: {} },
      { id: 'foreign-u', runId: 'other-run', kind: 'harness', stage: 'runtime:background_unresolved' }
    ])
    try {
      const content = readResultContent(sink, 'task-1', { maxChars: 100 })
      expect(content).toEqual({ text: 'OWN ONE\n\nOWN TWO', backgroundActive: 0, backgroundUnresolved: false, textTruncated: false, nextTextOffset: null })
    } finally {
      sink.close()
    }
  })

  it('keeps an explicit empty body available when background metadata is absent', () => {
    const { sink } = taskWithArchive([])
    try {
      const content = readResultContent(sink, 'task-1', { maxChars: 100 })
      expect(content).toEqual({ text: '', backgroundActive: 0, backgroundUnresolved: false, textTruncated: false, nextTextOffset: null })
    } finally {
      sink.close()
    }
  })
})
