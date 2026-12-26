import { expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { submitAgentWake } from '../../daemon/agent-wake'
import { createSessionToolSource } from '../../daemon/mcp/groups/session-source'
import { queueEditLocalOps } from '../../daemon/local-ops/host-queue'
import { restoreQueuedSteersAfterTerminal } from '../../daemon/orchestration-run-terminal'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import type { OrchestrationCommand, RunEffectResultPayload } from './orchestrator-commands'
import { recoverOrchestrationOnStartup } from './recovery'
import { PROMPT_PREVIEW_MAX_CHARS, USER_TEXT_PREVIEW_MAX_CHARS } from './types'

const PEER_A = `peer:${'a'.repeat(64)}`
const SESSION = 'sess-projection-queue'

function submit(input: {
  commandId: string
  runId: string
  claimMode: 'immediate' | 'queued'
  prompt: string
}): OrchestrationCommand {
  const payload = {
    runId: input.runId,
    sessionKey: SESSION,
    provider: 'claude' as const,
    profile: 'default',
    cwd: '/tmp/ws',
    promptPreview: input.prompt,
    userTextPreview: input.prompt,
    claimMode: input.claimMode,
    leaseOwner: 'daemon-1'
  }
  return {
    type: 'run.submit',
    commandId: input.commandId,
    actor: PEER_A,
    scope: 'local',
    at: 1_700_000_000_000,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  }
}

function editQueuedRun(sink: EventSink) {
  return queueEditLocalOps({ orchestrationReader: () => sink } as never)['agent:editQueuedRun']
}

function runStep(sink: EventSink, runId: string, step: RunEffectResultPayload['step']) {
  const payload = { runId, step }
  expect(sink.execute({
    type: 'run.effect_result', commandId: `effect:${runId}:${step}`, actor: `effect:${runId}`, scope: 'system',
    at: 1_700_000_000_100, payload, payloadSha256: sha256Hex(canonicalJson(payload))
  }).kind).toBe('accepted')
}

it.each(['admitted', 'dispatched', 'admitted_and_dispatched'] as const)(
  'claims a queued request that reached an idle session before Provider binding (%s)', (step) => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-queue-idle-'))
    const sink = EventSink.open({ userDataDir, authorizedActors: [PEER_A] })
    try {
      const request = submit({ commandId: 'idle', runId: 'next', claimMode: 'queued', prompt: 'after completion' })
      expect(sink.execute(request).kind).toBe('accepted')
      expect(sink.getRun('next')?.lifecycle).toBe('recorded')
      runStep(sink, 'next', step)
      expect(sink.getSession(SESSION)?.activeRunId).toBe('next')
      expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
      runStep(sink, 'next', 'failed')
      expect(sink.getSession(SESSION)?.activeRunId).toBeNull()
      expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
    } finally {
      sink.close()
      rmSync(userDataDir, { recursive: true, force: true })
    }
  }
)

it.each(['failed', 'cancelled', 'recovered'] as const)('tracks the promoted queue entry until it is %s', (outcome) => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-queue-active-'))
  const sink = EventSink.open({ userDataDir, authorizedActors: [PEER_A] })
  try {
    expect(sink.execute(submit({ commandId: 'first', runId: 'live', claimMode: 'immediate', prompt: 'first' })).kind).toBe('accepted')
    expect(sink.execute(submit({ commandId: 'second', runId: 'next', claimMode: 'queued', prompt: 'next' })).kind).toBe('accepted')
    expect(sink.getSession(SESSION)?.activeRunId).toBe('live')
    runStep(sink, 'live', 'cancelled')
    expect(sink.getSession(SESSION)?.activeRunId).toBeNull()
    runStep(sink, 'next', 'admitted')
    expect(sink.getSession(SESSION)?.activeRunId).toBe('next')
    runStep(sink, 'next', 'dispatched')
    expect(sink.getSession(SESSION)?.activeRunId).toBe('next')
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
    if (outcome === 'recovered') {
      recoverOrchestrationOnStartup({ sink, leaseOwner: 'daemon:restarted', now: 1_700_000_005_000 })
      expect(sink.getRun('next')?.lifecycle).toBe('interrupted')
    } else {
      runStep(sink, 'next', outcome)
    }
    expect(sink.getSession(SESSION)?.activeRunId).toBeNull()
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('does not let a late dispatch, bind or failure displace the current session owner', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-queue-owner-'))
  const sink = EventSink.open({ userDataDir, authorizedActors: [PEER_A] })
  try {
    expect(sink.execute(submit({ commandId: 'first', runId: 'live', claimMode: 'immediate', prompt: 'first' })).kind).toBe('accepted')
    expect(sink.execute(submit({ commandId: 'second', runId: 'next', claimMode: 'queued', prompt: 'next' })).kind).toBe('accepted')
    for (const step of ['dispatched', 'session_bound', 'failed'] as const) {
      runStep(sink, 'next', step)
      expect(sink.getSession(SESSION)?.activeRunId).toBe('live')
    }
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

function queueCommand(
  type: 'run.queue_steer' | 'run.queue_steer_result' | 'run.release_queue' | 'run.stop',
  commandId: string,
  payload: Record<string, unknown>
): OrchestrationCommand {
  return {
    type,
    commandId,
    actor: PEER_A,
    scope: 'local',
    at: 1_700_000_000_100,
    payload,
    payloadSha256: sha256Hex(canonicalJson(payload))
  } as unknown as OrchestrationCommand
}

function queueLiveAndQueued(sink: EventSink) {
  expect(sink.execute(submit({ commandId: 'q-live', runId: 'run-live', claimMode: 'immediate', prompt: '正在执行' })).kind).toBe('accepted')
  expect(sink.execute(submit({ commandId: 'q-queued', runId: 'run-queued', claimMode: 'queued', prompt: '排队正文' })).kind).toBe('accepted')
  expect(sink.execute(queueCommand('run.queue_steer', 'q-steer', {
    runId: 'run-queued', liveRunId: 'run-live', messageId: 'msg-1', promptDigest: 'a'.repeat(64)
  })).kind).toBe('accepted')
}

function steerResult(sink: EventSink, outcome: 'accepted' | 'rejected' | 'unknown', commandId: string, reason?: string) {
  return sink.execute(queueCommand('run.queue_steer_result', commandId, {
    runId: 'run-queued', liveRunId: 'run-live', messageId: 'msg-1', outcome,
    ...(reason ? { reason } : {})
  }))
}
it('D1: editing a queued run replaces the turn preview the user reads and replays the same rows', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-projection-queue-edit-'))
  try {
    let sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
    try {
      expect(sink.execute(submit({ commandId: 'e1', runId: 'run-live', claimMode: 'immediate', prompt: '正在执行' })).kind).toBe('accepted')
      expect(sink.execute(submit({ commandId: 'e2', runId: 'run-edit', claimMode: 'queued', prompt: '旧正文' })).kind).toBe('accepted')
      expect(sink.getTurnByRunId('run-edit')?.userTextPreview).toBe('旧正文')

      // The public queue edit entry the App calls with only a run id and the replacement prompt.
      expect(await editQueuedRun(sink)({ runId: 'run-edit', prompt: '改过的正文' })).toEqual({ ok: true })

      expect(sink.getRun('run-edit')?.promptPreview).toBe('改过的正文')
      expect(sink.getTurnByRunId('run-edit')?.userTextPreview).toBe('改过的正文')
      // The live turn is a different entry and keeps its own text.
      expect(sink.getTurnByRunId('run-live')?.userTextPreview).toBe('正在执行')
      const outbox = sink.handle.db
        .prepare("SELECT payload FROM orch_outbox WHERE run_id = 'run-edit' AND state = 'pending'")
        .get() as { payload: string }
      expect(JSON.parse(outbox.payload)).toMatchObject({ body: { storage: 'inline', inline: '改过的正文' } })
      expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
    } finally {
      sink.close()
    }

    // Reading the same projection back from disk keeps the replacement text.
    sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
    try {
      expect(sink.getTurnByRunId('run-edit')?.userTextPreview).toBe('改过的正文')
      expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
    } finally {
      sink.close()
    }
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
})

it('D1: a long edited prompt is cut to the preview limits instead of the full body being projected', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-projection-queue-truncate-'))
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
  try {
    expect(sink.execute(submit({ commandId: 't1', runId: 'run-live', claimMode: 'immediate', prompt: 'live' })).kind).toBe('accepted')
    expect(sink.execute(submit({ commandId: 't2', runId: 'run-edit', claimMode: 'queued', prompt: '旧正文' })).kind).toBe('accepted')
    const longPrompt = '长正文-'.repeat(200)
    expect(await editQueuedRun(sink)({ runId: 'run-edit', prompt: longPrompt })).toEqual({ ok: true })

    const run = sink.getRun('run-edit')
    const turn = sink.getTurnByRunId('run-edit')
    expect(run?.promptPreview).toBe(longPrompt.slice(0, PROMPT_PREVIEW_MAX_CHARS))
    expect(run?.promptPreview).toHaveLength(PROMPT_PREVIEW_MAX_CHARS)
    expect(turn?.userTextPreview).toBe(longPrompt.slice(0, USER_TEXT_PREVIEW_MAX_CHARS))
    expect(turn?.userTextPreview).toHaveLength(USER_TEXT_PREVIEW_MAX_CHARS)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

it('D1: an edited turn is returned by an incremental read after the old cursor', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-projection-queue-incremental-'))
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
  try {
    expect(sink.execute(submit({ commandId: 'i1', runId: 'run-live', claimMode: 'immediate', prompt: '正在执行' })).kind).toBe('accepted')
    expect(sink.execute(submit({ commandId: 'i2', runId: 'run-edit', claimMode: 'queued', prompt: '旧正文' })).kind).toBe('accepted')
    const source = createSessionToolSource({
      db: sink.handle.db,
      commit: { commitSeq: () => 0, waitForWake: async () => undefined }
    })
    const before = source.readSession({
      callerSessionKey: SESSION, sessionKey: SESSION, view: 'turns', limit: 10, maxCharsPerItem: 2000
    })
    const editedTurn = before?.items.find((item) => item.text === '旧正文')
    expect(editedTurn).toBeDefined()
    expect(editedTurn!.author).toBe('user')
    const oldSeq = editedTurn!.seq

    expect(await editQueuedRun(sink)({ runId: 'run-edit', prompt: '改过的正文' })).toEqual({ ok: true })

    const after = source.readSession({
      callerSessionKey: SESSION, sessionKey: SESSION, view: 'turns', afterSeq: oldSeq, limit: 10, maxCharsPerItem: 2000
    })
    expect(after?.items).toContainEqual(expect.objectContaining({ author: 'user', ordinal: editedTurn!.ordinal, text: '改过的正文' }))
    const full = source.readSession({
      callerSessionKey: SESSION, sessionKey: SESSION, view: 'turns', limit: 10, maxCharsPerItem: 2000
    })
    expect(full?.items.some((item) => item.author === 'user' && item.text === '旧正文')).toBe(false)
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

it.each(['pending', 'accepted', 'unknown'] as const)('refuses edits and duplicate steers while the receipt is %s', async (state) => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-steer-edit-'))
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
  try {
    queueLiveAndQueued(sink)
    if (state !== 'pending') expect(steerResult(sink, state, 'steer-response').kind).toBe('accepted')
    expect(await editQueuedRun(sink)({ runId: 'run-queued', prompt: '替换正文' }))
      .toEqual({ ok: false, reason: 'illegal_transition' })
    expect(sink.execute(queueCommand('run.queue_steer', 'retry', {
      runId: 'run-queued', liveRunId: 'run-live', messageId: 'msg-2', promptDigest: 'b'.repeat(64)
    })).kind).toBe('rejected')
    expect(sink.getRun('run-queued')).toMatchObject({
      queueHeld: true, promptPreview: '排队正文', queueSteerEvidence: { messageId: 'msg-1' }
    })
    expect(sink.getTurnByRunId('run-queued')?.userTextPreview).toBe('排队正文')
    const release = queueCommand('run.release_queue', 'release', { runId: 'run-queued' })
    if (state === 'unknown') {
      expect(restoreQueuedSteersAfterTerminal(sink, 'run-live')).toBe(0)
      expect(sink.execute(release).kind).toBe('accepted')
    } else {
      expect(sink.execute(release).kind).toBe('rejected')
      expect(restoreQueuedSteersAfterTerminal(sink, 'run-live')).toBe(1)
    }
    expect(sink.getRun('run-queued')).toMatchObject({ queuePosition: 1, queueSteerState: null })
    expect(sink.getRun('run-queued')?.queueHeld ?? false).toBe(false)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

it('does not let an earlier receipt consume a replacement prompt being steered', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-steer-late-'))
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
  try {
    queueLiveAndQueued(sink)
    expect(steerResult(sink, 'rejected', 'first-rejected').kind).toBe('accepted')
    expect(await editQueuedRun(sink)({ runId: 'run-queued', prompt: '替换正文' })).toEqual({ ok: true })
    expect(sink.execute(queueCommand('run.queue_steer', 'second', {
      runId: 'run-queued', liveRunId: 'run-live', messageId: 'msg-2', promptDigest: 'b'.repeat(64)
    })).kind).toBe('accepted')
    const consumed = (messageId: string) => sink.execute(queueCommand('run.queue_steer_result', `consume:${messageId}`, {
      runId: 'run-queued', liveRunId: 'run-live', messageId, outcome: 'consumed'
    }))
    expect(consumed('msg-1').kind).toBe('rejected')
    expect(sink.getRun('run-queued')).toMatchObject({
      lifecycle: 'queued', promptPreview: '替换正文', queueSteerEvidence: { messageId: 'msg-2' }
    })
    expect(consumed('msg-2').kind).toBe('accepted')
    expect(sink.getRun('run-queued')?.lifecycle).toBe('cancelled')
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

it('F36: an accepted queue steer projects pending confirmation, survives reopen, and is not completion', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-projection-queue-accepted-'))
  try {
    let sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
    try {
      queueLiveAndQueued(sink)
      expect(steerResult(sink, 'accepted', 'res-accepted').kind).toBe('accepted')
      expect(sink.getRun('run-queued')).toMatchObject({
        lifecycle: 'queued',
        queuePosition: 1,
        queueHeld: true,
        queueSteerState: 'pending',
        queueSteerEvidence: { status: 'pending_confirmation', messageId: 'msg-1' }
      })
      const stored = sink.handle.db
        .prepare("SELECT queue_steer_evidence AS evidence FROM orch_p_run WHERE run_id = 'run-queued'")
        .get() as { evidence: string }
      expect(JSON.parse(stored.evidence)).toMatchObject({
        status: 'pending_confirmation', messageId: 'msg-1', liveRunId: 'run-live'
      })
      // Accepted proves admission only: the message is held, not dispatched or cancelled.
      expect(sink.listEvents().filter((event) => event.type === 'run.cancelled' && event.runId === 'run-queued')).toHaveLength(0)
      expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
    } finally {
      sink.close()
    }

    sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
    try {
      expect(sink.getRun('run-queued')).toMatchObject({
        lifecycle: 'queued',
        queueHeld: true,
        queueSteerState: 'pending',
        queueSteerEvidence: { status: 'pending_confirmation', messageId: 'msg-1' }
      })
      expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
    } finally {
      sink.close()
    }
  } finally {
    rmSync(userData, { recursive: true, force: true })
  }
})

it('F36: duplicate and later steer outcomes project the latest state in event order', () => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-projection-queue-order-'))
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
  try {
    queueLiveAndQueued(sink)
    expect(steerResult(sink, 'accepted', 'res-accepted-1').kind).toBe('accepted')
    expect(steerResult(sink, 'accepted', 'res-accepted-2').kind).toBe('accepted')
    expect(sink.getRun('run-queued')).toMatchObject({
      queueSteerState: 'pending',
      queueHeld: true,
      queueSteerEvidence: { status: 'pending_confirmation', messageId: 'msg-1' }
    })
    // A late unknown receipt replaces acceptance; the entry stays held, never treated as delivered.
    expect(steerResult(sink, 'unknown', 'res-unknown', 'steer_timeout').kind).toBe('accepted')
    expect(sink.getRun('run-queued')).toMatchObject({
      lifecycle: 'queued',
      queueSteerState: 'unknown',
      queueHeld: true,
      queueSteerEvidence: { status: 'unknown', messageId: 'msg-1', message: 'steer_timeout' }
    })
    // A later refusal restores the queue slot and keeps the refusal receipt.
    expect(steerResult(sink, 'rejected', 'res-rejected', 'steer_unsupported').kind).toBe('accepted')
    expect(sink.getRun('run-queued')).toMatchObject({
      lifecycle: 'queued',
      queuePosition: 1,
      queueSteerState: null,
      queueSteerEvidence: { status: 'rejected', messageId: 'msg-1', message: 'steer_unsupported' }
    })
    expect(sink.getRun('run-queued')?.queueHeld ?? false).toBe(false)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

it('F36/F27: a queued stop reports unknown from projected accepted evidence, not not_sent', () => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-projection-queue-stop-'))
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
  try {
    queueLiveAndQueued(sink)
    expect(steerResult(sink, 'accepted', 'res-accepted').kind).toBe('accepted')
    expect(sink.getRun('run-queued')?.queueSteerEvidence).toMatchObject({ status: 'pending_confirmation' })
    expect(sink.execute(queueCommand('run.stop', 'stop-queued', { runId: 'run-queued', reason: 'removed_from_queue' })).kind).toBe('accepted')
    const delivery = sink.listEvents().find((event) => event.type === 'turn.delivery' && event.runId === 'run-queued')
    expect(delivery?.payload.delivery).toBe('unknown')
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

it('D1: an edit without a user text preview leaves the existing turn preview in place', () => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-projection-queue-reverse-'))
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
  try {
    expect(sink.execute(submit({ commandId: 'r1', runId: 'run-live', claimMode: 'immediate', prompt: 'live' })).kind).toBe('accepted')
    expect(sink.execute(submit({ commandId: 'r2', runId: 'run-edit', claimMode: 'queued', prompt: '旧正文' })).kind).toBe('accepted')
    const prompt = '只改运行预览'
    const turnBefore = sink.getTurnByRunId('run-edit')?.revSeq
    const payload = {
      runId: 'run-edit',
      promptPreview: prompt,
      body: { storage: 'inline' as const, sha256: sha256Hex(Buffer.from(prompt, 'utf8')), bytes: Buffer.byteLength(prompt), inline: prompt }
    }
    expect(sink.execute({
      type: 'run.queue_edit', commandId: 'r3', actor: PEER_A, scope: 'local', at: 1_700_000_000_100,
      payload, payloadSha256: sha256Hex(canonicalJson(payload))
    }).kind).toBe('accepted')
    expect(sink.getRun('run-edit')?.promptPreview).toBe(prompt)
    expect(sink.getTurnByRunId('run-edit')?.userTextPreview).toBe('旧正文')
    expect(sink.getTurnByRunId('run-edit')?.revSeq).toBe(turnBefore)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
})

it('F41: the public queue edit cannot rewrite a managed delegation wake or drop its refs', async () => {
  const userData = mkdtempSync(join(tmpdir(), 'scry-projection-queue-wake-edit-'))
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER_A] })
  try {
    expect(sink.execute(submit({ commandId: 'w-live', runId: 'run-live', claimMode: 'immediate', prompt: '正在执行' })).kind).toBe('accepted')
    const oldPrompt = '旧唤醒'
    const recorded = submitAgentWake(sink, {
      taskId: 'delegation:run-parent:1',
      parentRunId: 'run-parent',
      delegationRefs: ['result:task-1@5'],
      sessionKey: SESSION,
      provider: 'claude',
      profile: 'default',
      cwd: '/tmp/ws',
      prompt: oldPrompt
    }, 1_700_000_000_050)
    expect(recorded.status).toBe('recorded')
    const wakeRunId = recorded.runId!
    expect(sink.getRun(wakeRunId)).toMatchObject({
      lifecycle: 'queued',
      promptPreview: oldPrompt,
      delegationRefs: ['result:task-1@5'],
      intentCommandId: 'agent-wake:delegation:run-parent:1'
    })
    const outboxBefore = sink.handle.db
      .prepare("SELECT payload FROM orch_outbox WHERE run_id = ? AND state = 'pending'")
      .get(wakeRunId) as { payload: string }

    expect(await editQueuedRun(sink)({ runId: wakeRunId, prompt: '用户改写' })).toEqual({ ok: false, reason: 'invalid_target' })

    expect(sink.getRun(wakeRunId)).toMatchObject({
      promptPreview: oldPrompt,
      delegationRefs: ['result:task-1@5']
    })
    expect(sink.getTurnByRunId(wakeRunId)?.userTextPreview).toBe(oldPrompt)
    expect(sink.handle.db.prepare('SELECT payload FROM orch_outbox WHERE run_id = ? AND state = ?').get(wakeRunId, 'pending'))
      .toEqual(outboxBefore)
    expect(sink.listEvents().filter((event) => event.runId === wakeRunId && event.type === 'run.queue_edited')).toHaveLength(0)

    const nextPrompt = '合并后的唤醒'
    const payload = {
      runId: wakeRunId,
      promptPreview: nextPrompt,
      userTextPreview: nextPrompt,
      delegationRefs: ['result:task-1@5', 'result:task-2@6'],
      body: { storage: 'inline' as const, sha256: sha256Hex(Buffer.from(nextPrompt, 'utf8')), bytes: Buffer.byteLength(nextPrompt), inline: nextPrompt }
    }
    const rewrite = {
      type: 'run.queue_edit' as const,
      commandId: `delegation-wake-edit:${wakeRunId}:replay`,
      actor: 'system',
      scope: 'system',
      at: 1_700_000_000_100,
      payload,
      payloadSha256: sha256Hex(canonicalJson(payload))
    }
    expect(sink.execute(rewrite as OrchestrationCommand).kind).toBe('accepted')
    expect(sink.getRun(wakeRunId)).toMatchObject({
      promptPreview: nextPrompt,
      delegationRefs: ['result:task-1@5', 'result:task-2@6']
    })
    expect(sink.getTurnByRunId(wakeRunId)?.userTextPreview).toBe(nextPrompt)
    const outboxAfter = sink.handle.db
      .prepare("SELECT payload FROM orch_outbox WHERE run_id = ? AND state = 'pending'")
      .get(wakeRunId) as { payload: string }
    expect(JSON.parse(outboxAfter.payload)).toMatchObject({ body: { storage: 'inline', inline: nextPrompt } })

    expect(sink.execute(rewrite as OrchestrationCommand)).toMatchObject({ kind: 'duplicate', receipt: { status: 'accepted' } })
    expect(sink.listEvents().filter((event) => event.runId === wakeRunId && event.type === 'run.queue_edited')).toHaveLength(1)
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    sink.close()
    rmSync(userData, { recursive: true, force: true })
  }
})
