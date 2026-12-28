import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { submitAgentWake } from './agent-wake'
import { hostQueueLocalOps } from './local-ops/host-queue'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function sinkWithSession(): EventSink {
  const userData = mkdtempSync(join(tmpdir(), 'scry-wake-'))
  dirs.push(userData)
  const sink = EventSink.open({ userDataDir: userData })
  try {
    const payload = { sessionKey: 'native-1', provider: 'pi', profile: null, cwd: '/w' }
    const created = sink.execute({
      type: 'session.create',
      commandId: 'create-1',
      actor: 'system',
      scope: 'system',
      at: 1,
      payload,
      payloadSha256: sha256Hex(canonicalJson(payload))
    })
    expect(created.kind).toBe('accepted')
    expect(sink.getSession('native-1')).toMatchObject({
      sessionKey: 'native-1', provider: 'pi', profile: null, cwd: '/w'
    })
    return sink
  } catch (error) {
    sink.close()
    throw error
  }
}

const wake = {
  taskId: 'task-1', sessionKey: 'native-1', provider: 'pi', profile: null,
  cwd: '/w', prompt: '后台任务已完成：读取日志'
}

// C3: a finished background task wakes the session once, as an agent-origin queued run, so the
// reply is not stranded and never overtakes work that is already live.

describe('agent wake', () => {
  it('keeps the real delegation instructions in the outbox but out of the desktop queue', async () => {
    const sink = sinkWithSession()
    try {
      const prompt = '（委派结果通知）请按 taskId 读取并核验。ref:question:child@1'
      const parent = submitAgentWake(sink, wake, 1000)
      const notice = submitAgentWake(sink, {
        ...wake, prompt, taskId: 'delegation:parent:1', parentRunId: parent.runId,
        delegationRefs: ['question:child@1', 'result:other@2']
      }, 1001)
      const ordinary = submitAgentWake(sink, { ...wake, prompt, taskId: 'background:ordinary', parentRunId: parent.runId }, 1002)
      expect(notice.status).toBe('recorded')
      expect(ordinary.status).toBe('recorded')
      const pending = () => sink.handle.db.prepare(
        "SELECT payload FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start' AND state = 'pending'"
      ).get(notice.runId!) as { payload: string }
      const before = pending()
      expect(before.payload).toContain(prompt)
      const read = hostQueueLocalOps({ orchestrationReader: () => sink } as never)['agent:hostQueue']
      const answer = await read({ sessionId: wake.sessionKey })
      expect(answer).toMatchObject({ resolved: true, entries: [
        { runId: notice.runId, position: 1, origin: 'agent', delegationNotice: true, promptPreview: null, promptText: null },
        { runId: ordinary.runId, position: 2, origin: 'agent', promptPreview: prompt, promptText: null }
      ] })
      expect(pending()).toEqual(before)
      expect(sink.getRun(notice.runId!)).toMatchObject({
        lifecycle: 'queued', promptPreview: prompt, delegationRefs: ['question:child@1', 'result:other@2']
      })
    } finally { sink.close() }
  })

  it('records one agent-origin queued run', () => {
    const sink = sinkWithSession()
    try {
      const result = submitAgentWake(sink, wake, 1_700_000_000_000)
      expect(result.status).toBe('recorded')
      const run = sink.getRun(result.runId!)
      // Nothing was live on the session, so the wake is recorded and immediately claimable; it only
      // becomes `queued` when an earlier run is still live.
      expect(run).toMatchObject({ origin: 'agent', lifecycle: 'recorded', sessionKey: 'native-1' })
      const pending = sink.handle.db.prepare(
        "SELECT state FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start'"
      ).get(result.runId!) as { state: string }
      expect(pending.state).toBe('pending')
      const intent = sink.listEvents().find((row) => row.type === 'run.intent_recorded')
      expect(intent?.payload).toMatchObject({ origin: 'agent' })
      const began = sink.listEvents().find((row) => row.type === 'turn.began')
      expect(began?.payload).toMatchObject({ author: 'agent' })
    } finally { sink.close() }
  })

  it('wakes once for the same task', () => {
    const sink = sinkWithSession()
    try {
      const first = submitAgentWake(sink, wake, 1_700_000_000_000)
      const second = submitAgentWake(sink, wake, 1_700_000_001_000)
      expect(second.status).toBe('duplicate')
      expect(second.runId).toBe(first.runId)
      expect(sink.listEvents().filter((row) => row.type === 'run.intent_recorded')).toHaveLength(1)
    } finally { sink.close() }
  })

  it('refuses to wake without a task or session identity', () => {
    const sink = sinkWithSession()
    try {
      expect(submitAgentWake(sink, { ...wake, taskId: '' }, 1)).toEqual({ status: 'unavailable', reason: 'agent_wake_missing_identity' })
    } finally { sink.close() }
  })
})
