import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { OUTBOX_LEASE_MS, OUTBOX_MAX_ATTEMPTS, claimNextEffect, failEffect, reclaimExpiredLeases } from '../host-runtime/orchestration/effect-outbox'
import { readDelegationDraftCleanupsInDb, resumeBodyErasure } from '../host-runtime/orchestration/event-sink-maintenance'
import { settleEffectRow } from '../main/remote/effect-settlement'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { OrchestrationStoreError } from '../host-runtime/orchestration/types'
import { SESSION_MESSAGING_LIMITS } from '../shared/session-messaging-limits'
import { createOutboxGate } from './orchestration-outbox-gate'
import { recoverOrchestrationOnStartup } from '../host-runtime/orchestration/recovery'
import { parseRouting } from '../main/remote/host-controller-routing'
import { ConversationStore } from '../main/conversation-store'
import { ConversationService } from '../main/conversation-service'
import type { PiAgentProfile } from '../main/pi-agent-profiles'
import type { ProviderDescriptor } from '../shared/provider'
import {
  acceptSessionDelegate,
  completeDelegation,
  delegationIntentDigest,
  delegationReservation,
  executeDelegationCreateEffect,
  resolveDelegateTargetFallback,
  resumeDelegationDraftCleanup,
  type SessionDelegateTargetResolution
} from './session-delegation'
import { interruptDelegationTask } from './session-delegation-delivery'
import { workspaceKeyForCwd } from './workspace-key'
import { createDelegateTargetResolver } from './delegate-target'
import { messageLaunch, routeMessageStart } from './message-launch'
import { startDaemonInjectionService, type DaemonInjectionService } from './mcp/injection-service'

async function call(url: string, credential: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  })
  const body = (await response.json()) as { result?: { content?: { text?: string }[]; isError?: boolean } }
  const text = body.result?.content?.[0]?.text
  return text ? JSON.parse(text) as Record<string, unknown> : { code: 'no_content', isError: body.result?.isError }
}

let dir: string
let sink: EventSink
let service: DaemonInjectionService
let rpc: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>
let pumps = 0
const preparedTrust: Array<{ runId: string; provider: string; cwd: string }> = []

function prepareTrustGate(runId: string, provider: string, cwd: string): void {
  preparedTrust.push({ runId, provider, cwd })
}

function exec(type: string, commandId: string, payload: Record<string, unknown>) {
  return sink.execute({
    type, commandId, actor: 'user:local', scope: 'local', at: 1_700_000_000_000,
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  } as never)
}

/** Simulates a lost persist acknowledgement while the draft file landed, then one read hook. */
class ReusedDraftStore extends ConversationStore {
  persistFailures = 1
  onRead: (() => void) | undefined
  override async persist(conversation: Parameters<ConversationStore['persist']>[0], exclusive = false) {
    await super.persist(conversation, exclusive)
    if (this.persistFailures > 0) {
      this.persistFailures -= 1
      throw new Error('storage acknowledgement lost')
    }
  }
  override async read(id: string) {
    const hook = this.onRead
    if (hook) {
      this.onRead = undefined
      hook()
    }
    return super.read(id)
  }
}

/** Lets a test fail selected reads as a transient storage error before falling back to the real store. */
class FlakyReadStore extends ReusedDraftStore {
  failReads = 0
  override async read(id: string) {
    if (this.failReads > 0) {
      this.failReads -= 1
      throw new Error('storage command timed out')
    }
    return super.read(id)
  }
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'scry-delegate-'))
  preparedTrust.length = 0
  sink = EventSink.open({ userDataDir: dir })
  exec('session.create', 'parent', { sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir, title: 'Parent secret title' })
  exec('run.submit', 'parent-run', {
    runId: 'parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
    claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
  })
  service = await startDaemonInjectionService({
    authority: () => ({
      sink,
      pump: () => { pumps += 1 },
      subscribeHub: { commitSeq: 0, waitForWake: async () => undefined },
      prepareTrustGate
    })
  })
  const endpoint = (await service.ensure({ providerId: 'claude', providerSessionKey: 'p-parent', sessionKey: 'parent' }))!
  rpc = (name, args) => call(endpoint.url!, endpoint.credential, name, args)
})

afterEach(async () => {
  await service?.shutdown()
  sink.close()
  rmSync(dir, { recursive: true, force: true })
})

describe('scry_session_delegate durable creation', () => {
  it.each(['/help', '  /tmp/report.txt', '\n /review'])('refuses an unsendable first turn before creating a child: %s', async (task) => {
    const result = await rpc('scry_session_delegate', { clientRequestId: 'slash', task, providerId: 'claude' })
    expect(result).toMatchObject({ code: 'invalid_request' })
    expect(sink.handle.db.prepare('SELECT COUNT(*) FROM orch_p_delegation').pluck().get()).toBe(0)
    expect(sink.handle.db.prepare('SELECT COUNT(*) FROM orch_p_session').pluck().get()).toBe(1)
    expect(sink.handle.db.prepare('SELECT COUNT(*) FROM orch_p_run WHERE parent_run_id IS NOT NULL').pluck().get()).toBe(0)
    const valid = await rpc('scry_session_delegate', { clientRequestId: 'slash', task: '检查 /tmp/report.txt', providerId: 'claude' })
    expect(valid).toMatchObject({ status: 'accepted' })
  })

  it.each(['pi:default', 'pi:rotom'])('refuses %s before the fallback path accepts a new child', async (id) => {
    const result = await rpc('scry_session_delegate', {
      clientRequestId: 'old-id', task: '检查构建', providerId: 'pi', agentProfileId: id
    })
    expect(result).toMatchObject({ code: 'provider_unavailable' })
    expect(sink.handle.db.prepare('SELECT COUNT(*) FROM orch_p_delegation').pluck().get()).toBe(0)
  })

  it('records the task, automatic grant and a real agent first dispatch with the frozen target', async () => {
    const task = '检查登录流程并给出修复建议'
    const result = await rpc('scry_session_delegate', {
      clientRequestId: 'req-1', task, title: '登录检查',
      providerId: 'rotom', agentProfileId: 'rotom:default',
      model: { id: 'rotom-default' }, effort: 'high'
    })
    expect(result).toMatchObject({
      status: 'accepted', parentRunId: 'parent-run-id', stage: 'ready',
      target: { providerId: 'rotom', agentProfileId: 'rotom:default', runtimeProvider: 'pi_rpc', model: { id: 'rotom-default' }, effort: 'high', permissionMode: 'full_access', cwd: dir }
    })
    const taskId = String(result.taskId)
    const childSessionKey = String(result.sessionKey)
    expect(preparedTrust).toContainEqual({ runId: taskId, provider: 'rotom', cwd: dir })
    expect(result.runId).toBe(taskId)
    expect(sink.getSession(childSessionKey)).toMatchObject({ provider: 'rotom', profile: 'rotom:default', cwd: dir, parentSessionKey: 'parent', createdBy: 'agent:p-parent' })
    expect(sink.getRun(taskId)).toMatchObject({
      sessionKey: childSessionKey, provider: 'rotom', profile: 'rotom:default', cwd: dir,
      origin: 'agent', parentRunId: 'parent-run-id', permissionMode: 'full_access', promptPreview: null
    })
    const turn = sink.getTurnByRunId(taskId)
    expect(turn).toMatchObject({ author: 'agent', ordinal: 1, userTextPreview: null })
    const grants = sink.handle.db.prepare('SELECT caller_session_key, target_session_key FROM orch_p_session_message_grant WHERE caller_session_key=? AND target_session_key=?').all('parent', childSessionKey)
    expect(grants).toHaveLength(1)
    const outbox = sink.handle.db.prepare("SELECT payload FROM orch_outbox WHERE kind='provider.run.start' AND run_id=?").get(taskId) as { payload: string }
    const routing = parseRouting(JSON.parse(outbox.payload).body.inline, 'local')
    expect(routing).toMatchObject({
      providerId: 'rotom', agentProfileId: 'rotom:default', cwd: dir, prompt: task,
      modelId: 'rotom-default', effort: 'high', permissionMode: 'full_access', runtimeProvider: 'pi_rpc'
    })
    const childEvents = sink.listEvents().filter((event) => event.seq > 5)
    expect(JSON.stringify(childEvents)).not.toContain('Parent secret title')
    const stored = await new ConversationStore(dir).read(childSessionKey)
    expect(stored?.delegation).toMatchObject({ taskId, parentSessionKey: 'parent', parentRunId: 'parent-run-id', providerId: 'rotom' })
    expect(stored?.turns).toEqual([])
  })

  it('replays the same key and payload without creating a second task and refuses a conflicting payload', async () => {
    const first = await rpc('scry_session_delegate', { clientRequestId: 'same', task: '任务一', providerId: 'claude' })
    expect(first).toMatchObject({ status: 'accepted' })
    const second = await rpc('scry_session_delegate', { clientRequestId: 'same', task: '任务一', providerId: 'claude' })
    expect(second).toMatchObject({ taskId: first.taskId, sessionKey: first.sessionKey, runId: first.runId })
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation').get()).toMatchObject({ count: 1 })
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_run WHERE parent_run_id=?').get('parent-run-id')).toMatchObject({ count: 1 })
    const conflict = await rpc('scry_session_delegate', { clientRequestId: 'same', task: '任务二', providerId: 'claude' })
    expect(conflict).toMatchObject({ code: 'command_payload_conflict' })
  })

  it('refuses escalation when the target Provider only supports a wider tier', async () => {
    // The parent session is occupied by its first run, so use a fresh caller session.
    exec('session.create', 'parent2', { sessionKey: 'parent2', provider: 'claude', profile: null, cwd: dir })
    exec('run.submit', 'parent2-run', {
      runId: 'parent2-run-id', sessionKey: 'parent2', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', permissionMode: 'default'
    })
    const endpoint = (await service.ensure({ providerId: 'claude', providerSessionKey: 'p-parent2', sessionKey: 'parent2' }))!
    const result = await call(endpoint.url!, endpoint.credential, 'scry_session_delegate', {
      clientRequestId: 'escalate', task: '需要更高权限', providerId: 'rotom'
    })
    expect(result).toMatchObject({ code: 'permission_mode_escalation_denied' })
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation WHERE parent_session_key=?').get('parent2')).toMatchObject({ count: 0 })
  })

  it('resolves fallback permissions from Provider effects instead of provider-agnostic defaults', async () => {
    exec('session.create', 'fallback-direct-default', { sessionKey: 'fallback-direct-default', provider: 'claude', profile: null, cwd: dir })
    exec('run.submit', 'fallback-direct-default-run', {
      runId: 'fallback-direct-default-run-id', sessionKey: 'fallback-direct-default', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', permissionMode: 'default'
    })
    const defaultResolution = resolveDelegateTargetFallback({
      sink,
      caller: { sessionKey: 'fallback-direct-default', providerSessionKey: 'p-fallback-direct-default', runId: 'fallback-direct-default-run-id', hop: 0, grantId: '' },
      callerRun: sink.getRun('fallback-direct-default-run-id')!,
      callerSession: sink.getSession('fallback-direct-default')!,
      request: { clientRequestId: 'direct-codex-default', task: '默认档位应按效果比较', providerId: 'codex' }
    })
    expect(defaultResolution).toMatchObject({ ok: false, code: 'permission_mode_escalation_denied' })

    exec('session.create', 'fallback-direct-review', { sessionKey: 'fallback-direct-review', provider: 'claude', profile: null, cwd: dir })
    exec('run.submit', 'fallback-direct-review-run', {
      runId: 'fallback-direct-review-run-id', sessionKey: 'fallback-direct-review', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', permissionMode: 'auto_review'
    })
    const reviewResolution = resolveDelegateTargetFallback({
      sink,
      caller: { sessionKey: 'fallback-direct-review', providerSessionKey: 'p-fallback-direct-review', runId: 'fallback-direct-review-run-id', hop: 0, grantId: '' },
      callerRun: sink.getRun('fallback-direct-review-run-id')!,
      callerSession: sink.getSession('fallback-direct-review')!,
      request: { clientRequestId: 'direct-codex-review', task: '审查器不同不可映射', providerId: 'codex' }
    })
    expect(reviewResolution).toMatchObject({ ok: false, code: 'permission_mode_escalation_denied' })
  })

  it('refuses cross-Provider fallback escalation when the target effect is wider than the caller', async () => {
    exec('session.create', 'fallback-wider', { sessionKey: 'fallback-wider', provider: 'claude', profile: null, cwd: dir })
    exec('run.submit', 'fallback-wider-run', {
      runId: 'fallback-wider-run-id', sessionKey: 'fallback-wider', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', permissionMode: 'default'
    })
    const result = await acceptSessionDelegate({
      caller: { sessionKey: 'fallback-wider', providerSessionKey: 'p-fallback-wider', runId: 'fallback-wider-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'fallback-codex-default', task: '跨 Provider 不可隐式放宽', providerId: 'codex' }
    }, { sink, now: () => 1_700_000_000_600 })
    expect(result).toMatchObject({ status: 'rejected', code: 'permission_mode_escalation_denied' })
    expect(sink.getDelegationByClientRequest('fallback-wider', 'fallback-codex-default')).toBeUndefined()
  })

  it('keeps Provider reviewer identity in the fallback resolver and allows compatible cross-Provider modes', async () => {
    exec('session.create', 'fallback-reviewer', { sessionKey: 'fallback-reviewer', provider: 'claude', profile: null, cwd: dir })
    exec('run.submit', 'fallback-reviewer-run', {
      runId: 'fallback-reviewer-run-id', sessionKey: 'fallback-reviewer', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', permissionMode: 'auto_review'
    })
    const denied = await acceptSessionDelegate({
      caller: { sessionKey: 'fallback-reviewer', providerSessionKey: 'p-fallback-reviewer', runId: 'fallback-reviewer-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'fallback-codex-review', task: '不同 Provider 审查器不可映射', providerId: 'codex' }
    }, { sink, now: () => 1_700_000_000_610 })
    expect(denied).toMatchObject({ status: 'rejected', code: 'permission_mode_escalation_denied' })

    exec('session.create', 'fallback-compatible', { sessionKey: 'fallback-compatible', provider: 'claude', profile: null, cwd: dir })
    exec('run.submit', 'fallback-compatible-run', {
      runId: 'fallback-compatible-run-id', sessionKey: 'fallback-compatible', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', permissionMode: 'auto_accept_edits'
    })
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'fallback-compatible', providerSessionKey: 'p-fallback-compatible', runId: 'fallback-compatible-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'fallback-codex-contained', task: '兼容跨 Provider 组合允许', providerId: 'codex' }
    }, { sink, now: () => 1_700_000_000_620 })
    expect(accepted).toMatchObject({ status: 'accepted', target: { providerId: 'codex', permissionMode: 'default' } })
  })

  it('withholds the first dispatch after an explicit parent stop without discarding the accepted task', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'durable', task: '父会话停止后不再派发', providerId: 'rotom' }
    }, { sink, now: () => 1_700_000_000_100 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const childSessionKey = String(accepted.sessionKey)
    exec('run.stop', 'stop-parent', { runId: 'parent-run-id' })
    const { delegationId } = delegationReservation('parent', 'durable')
    const completed = await completeDelegation(sink, delegationId, { prepareTrustGate })
    expect(completed.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(sink.getDelegation(delegationId)?.failureReason).toContain('停止')
    expect(sink.getSession(childSessionKey)).toBeUndefined()
    expect(sink.getRun(String(accepted.taskId))).toBeUndefined()
    expect(await new ConversationStore(dir).read(childSessionKey)).toBeNull()
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_outbox WHERE kind=? AND run_id=?')
      .get('provider.run.start', String(accepted.taskId))).toMatchObject({ count: 0 })
  })

  it('still dispatches the accepted task after the parent run ended naturally', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'natural', task: '父会话自然结束后仍要创建', providerId: 'rotom' }
    }, { sink, now: () => 1_700_000_000_200 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const childSessionKey = String(accepted.sessionKey)
    const settled = sink.execute({
      type: 'run.effect_result',
      commandId: 'parent-natural-settled',
      actor: 'user:local',
      scope: 'local',
      at: 1_700_000_000_210,
      payload: { runId: 'parent-run-id', step: 'settled' },
      payloadSha256: sha256Hex(canonicalJson({ runId: 'parent-run-id', step: 'settled' }))
    } as never)
    expect(settled.kind).toBe('accepted')
    expect(sink.getRun('parent-run-id')).toMatchObject({ lifecycle: 'settled', stopState: null })
    const { delegationId } = delegationReservation('parent', 'natural')
    const completed = await completeDelegation(sink, delegationId, { prepareTrustGate })
    expect(completed.outcome).toBe('done')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(childSessionKey)).toMatchObject({ parentSessionKey: 'parent', provider: 'rotom' })
    expect(sink.getRun(String(accepted.taskId))).toMatchObject({ origin: 'agent', parentRunId: 'parent-run-id' })
    expect((await new ConversationStore(dir).read(childSessionKey))?.delegation?.taskId).toBe(accepted.taskId)
  })

  it('fails the accepted task when a user starts a new run after the parent ended naturally', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'takeover', task: '父会话被用户接管后不再派发', providerId: 'rotom' }
    }, { sink, now: () => 1_700_000_000_220 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const childSessionKey = String(accepted.sessionKey)
    const settled = sink.execute({
      type: 'run.effect_result',
      commandId: 'parent-settled-before-takeover',
      actor: 'user:local',
      scope: 'local',
      at: 1_700_000_000_230,
      payload: { runId: 'parent-run-id', step: 'settled' },
      payloadSha256: sha256Hex(canonicalJson({ runId: 'parent-run-id', step: 'settled' }))
    } as never)
    expect(settled.kind).toBe('accepted')
    expect(sink.getSession('parent')?.activeRunId).toBeNull()
    exec('run.submit', 'takeover-run', {
      runId: 'takeover-run', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', permissionMode: 'default'
    })
    expect(sink.getSession('parent')?.activeRunId).toBe('takeover-run')
    const { delegationId } = delegationReservation('parent', 'takeover')
    const completed = await completeDelegation(sink, delegationId, { prepareTrustGate })
    expect(completed.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(sink.getDelegation(delegationId)?.failureReason).toContain('接管')
    expect(sink.getSession(childSessionKey)).toBeUndefined()
    expect(sink.getRun(String(accepted.taskId))).toBeUndefined()
    expect(await new ConversationStore(dir).read(childSessionKey)).toBeNull()
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_outbox WHERE kind=? AND run_id=?')
      .get('provider.run.start', String(accepted.taskId))).toMatchObject({ count: 0 })
    expect(sink.getSession('parent')?.activeRunId).toBe('takeover-run')
  })

  it('still dispatches after a natural end when only an unrelated queued run or a system wake is present', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'wake-allowed', task: '系统唤醒不当作父会话接管', providerId: 'rotom' }
    }, { sink, now: () => 1_700_000_000_240 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    exec('run.submit', 'queued-unrelated', {
      runId: 'queued-unrelated', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'queued', permissionMode: 'default'
    })
    expect(sink.getRun('queued-unrelated')).toMatchObject({ lifecycle: 'queued' })
    const settled = sink.execute({
      type: 'run.effect_result',
      commandId: 'parent-settled-before-wake',
      actor: 'user:local',
      scope: 'local',
      at: 1_700_000_000_250,
      payload: { runId: 'parent-run-id', step: 'settled' },
      payloadSha256: sha256Hex(canonicalJson({ runId: 'parent-run-id', step: 'settled' }))
    } as never)
    expect(settled.kind).toBe('accepted')
    expect(sink.getSession('parent')?.activeRunId).toBeNull()
    const { delegationId } = delegationReservation('parent', 'wake-allowed')
    const completed = await completeDelegation(sink, delegationId, { prepareTrustGate })
    expect(completed.outcome).toBe('done')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(String(accepted.sessionKey))).toMatchObject({ parentSessionKey: 'parent', provider: 'rotom' })

    exec('session.create', 'wake-parent', { sessionKey: 'wake-parent', provider: 'claude', profile: null, cwd: dir })
    exec('run.submit', 'wake-parent-run-submit', {
      runId: 'wake-parent-run', sessionKey: 'wake-parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const woken = await acceptSessionDelegate({
      caller: { sessionKey: 'wake-parent', providerSessionKey: 'p-wake-parent', runId: 'wake-parent-run', hop: 0, grantId: '' },
      request: { clientRequestId: 'wake-parent-allowed', task: '系统唤醒不当作父会话接管', providerId: 'rotom' }
    }, { sink, now: () => 1_700_000_000_242 })
    if (woken.status !== 'accepted') throw new Error(`expected accepted: ${JSON.stringify(woken)}`)
    expect(woken).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const wakeSettled = sink.execute({
      type: 'run.effect_result',
      commandId: 'wake-parent-settled',
      actor: 'user:local',
      scope: 'local',
      at: 1_700_000_000_252,
      payload: { runId: 'wake-parent-run', step: 'settled' },
      payloadSha256: sha256Hex(canonicalJson({ runId: 'wake-parent-run', step: 'settled' }))
    } as never)
    expect(wakeSettled.kind).toBe('accepted')
    const wakePayload = {
      runId: 'wake-run', sessionKey: 'wake-parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', origin: 'agent', parentRunId: 'wake-parent-run'
    }
    const wakeSubmit = sink.execute({
      type: 'run.submit',
      commandId: 'agent-wake:delegation:wake-parent-run:wake-1',
      actor: 'system',
      scope: 'system',
      at: 1_700_000_000_254,
      payload: wakePayload,
      payloadSha256: sha256Hex(canonicalJson(wakePayload))
    } as never)
    expect(wakeSubmit.kind).toBe('accepted')
    expect(sink.getRun('wake-run')).toMatchObject({ ownerActor: 'system', lifecycle: 'recorded' })
    expect(sink.getSession('wake-parent')?.activeRunId).toBe('wake-run')
    const { delegationId: wakeDelegationId } = delegationReservation('wake-parent', 'wake-parent-allowed')
    const wakeCompleted = await completeDelegation(sink, wakeDelegationId, { prepareTrustGate })
    expect(wakeCompleted.outcome).toBe('done')
    expect(sink.getDelegation(wakeDelegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(String(woken.sessionKey))).toMatchObject({ parentSessionKey: 'wake-parent', provider: 'rotom' })
  })

  it('rejects a delegating run whose run cwd differs from the parent session before capturing a baseline', async () => {
    const otherDir = join(dir, 'drift-workspace')
    mkdirSync(otherDir)
    exec('session.create', 'drift-parent', { sessionKey: 'drift-parent', provider: 'claude', profile: null, cwd: dir })
    exec('run.submit', 'drift-parent-run', {
      runId: 'drift-parent-run-id', sessionKey: 'drift-parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', permissionMode: 'default'
    })
    exec('session.import', 'move-drift-parent', {
      sessionKey: 'drift-parent', cwd: otherDir, ts: 1_700_000_000_260, provider: 'claude', profile: null, evidence: ['test']
    })
    expect(sink.getSession('drift-parent')?.cwd).toBe(otherDir)
    expect(sink.getRun('drift-parent-run-id')?.cwd).toBe(dir)
    const result = await acceptSessionDelegate({
      caller: { sessionKey: 'drift-parent', providerSessionKey: 'p-drift', runId: 'drift-parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'drift-workspace', task: '工作区漂移不得在受理后再失败', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_000_270, prepareTrustGate })
    expect(result).toMatchObject({ status: 'rejected', code: 'target_workspace_mismatch' })
    expect(preparedTrust).toEqual([])
    expect(sink.getDelegationByClientRequest('drift-parent', 'drift-workspace')).toBeUndefined()
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_outbox WHERE kind=?').get('session.delegate.create'))
      .toMatchObject({ count: 0 })
  })

  it('refuses an inline task body whose bytes no longer match the accepted digest', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'inline-corrupt', task: '原始任务正文', providerId: 'rotom' }
    }, { sink, now: () => 1_700_000_000_250 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const { delegationId } = delegationReservation('parent', 'inline-corrupt')
    const stored = sink.handle.db.prepare('SELECT body FROM orch_p_delegation WHERE delegation_id=?').get(delegationId) as { body: string }
    const body = JSON.parse(stored.body) as { storage: string; sha256: string; bytes: number; inline?: string }
    expect(body.storage).toBe('inline')
    expect(body.inline).toBe('原始任务正文')
    sink.handle.db.prepare('UPDATE orch_p_delegation SET body=? WHERE delegation_id=?')
      .run(JSON.stringify({ ...body, inline: '被篡改的任务正文' }), delegationId)

    const completed = await completeDelegation(sink, delegationId, { prepareTrustGate })
    expect(completed.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed', failureReason: 'delegation_task_body_corrupt' })
    expect(sink.getSession(String(accepted.sessionKey))).toBeUndefined()
    expect(sink.getRun(String(accepted.taskId))).toBeUndefined()
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_outbox WHERE kind=? AND run_id=?')
      .get('provider.run.start', String(accepted.taskId))).toMatchObject({ count: 0 })
  })

  it('withholds the first dispatch when the parent admitting grant was explicitly revoked', async () => {
    exec('session.create', 'helper', { sessionKey: 'helper', provider: 'claude', profile: null, cwd: dir })
    exec('session.create', 'parent3', { sessionKey: 'parent3', provider: 'claude', profile: null, cwd: dir })
    exec('session_message.grant', 'p3', {
      grantId: 'grant:p3',
      callerSessionKey: 'parent3',
      targetSessionKey: 'helper'
    })
    exec('run.submit', 'parent3-run', {
      runId: 'parent3-run-id', sessionKey: 'parent3', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access', grantId: 'grant:p3'
    })
    const accepted = await acceptSessionDelegate({
      caller: {
        sessionKey: 'parent3', providerSessionKey: 'p-parent3', runId: 'parent3-run-id',
        hop: 0, grantId: 'grant:p3'
      },
      request: { clientRequestId: 'revoked', task: '授权撤销后不再派发', providerId: 'rotom' }
    }, { sink, now: () => 1_700_000_000_300 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    expect(exec('session_message.revoke', 'revoke-parent3', { grantId: 'grant:p3' }).kind).toBe('accepted')
    const { delegationId } = delegationReservation('parent3', 'revoked')
    const completed = await completeDelegation(sink, delegationId, { prepareTrustGate })
    expect(completed.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(sink.getDelegation(delegationId)?.failureReason).toContain('撤销')
    expect(sink.getSession(String(accepted.sessionKey))).toBeUndefined()
    expect(sink.getRun(String(accepted.taskId))).toBeUndefined()
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_outbox WHERE kind=? AND run_id=?')
      .get('provider.run.start', String(accepted.taskId))).toMatchObject({ count: 0 })
  })

  it('freezes the host-resolved default target on acceptance and does not re-resolve it on retry', async () => {
    const rotomProfile: PiAgentProfile = {
      id: 'rotom:default', label: 'Rotom', executable: '/usr/local/bin/rotom', providerId: 'rotom'
    }
    let catalog = {
      models: [
        { model: { id: 'default-a', providerId: 'up-a' }, label: 'A', isDefault: true, efforts: [{ id: 'high', label: 'high', isDefault: true }] },
        { model: { id: 'other-a', providerId: 'up-x' }, label: 'X', efforts: [{ id: 'low', label: 'low' }] }
      ],
      permissions: [{ id: 'full_access' as const, label: 'full', description: 'full' }]
    }
    let resolved = 0
    const resolveTarget = createDelegateTargetResolver({
      sink: () => sink,
      registry: () => ({
        describe: async () => [
          { id: 'claude', label: 'Claude', runtimeProvider: 'claude_sdk', transport: 'fixture', available: true, capabilities: { skills: 'none', mcp: 'none', commands: 'none', account: 'none' } },
          { id: 'rotom', label: 'Rotom', runtimeProvider: 'pi_rpc', transport: 'fixture', available: true, capabilities: { skills: 'none', mcp: 'none', commands: 'none', account: 'none' } }
        ] as ProviderDescriptor[],
        runControls: async (context) => {
          resolved += 1
          return { providerId: context.providerId, mode: 'read', state: 'ready', data: catalog, observedAt: 1 }
        }
      }),
      profiles: { resolve: async (providerId, id) => providerId === 'rotom' && id === 'rotom:default' ? rotomProfile : undefined }
    })
    const caller = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
    const request = { clientRequestId: 'frozen', task: '冻结默认目标', providerId: 'rotom' }
    const first = await acceptSessionDelegate({ caller, request }, { sink, now: () => 1_700_000_000_500, resolveTarget })
    expect(first).toMatchObject({
      status: 'accepted',
      target: { providerId: 'rotom', agentProfileId: 'rotom:default', model: { id: 'default-a', providerId: 'up-a' }, effort: 'high', permissionMode: 'full_access' }
    })
    if (first.status !== 'accepted') throw new Error('expected accepted')
    const resolutions = resolved
    expect(resolutions).toBe(1)
    catalog = {
      models: [{ model: { id: 'default-b', providerId: 'up-b' }, label: 'B', isDefault: true, efforts: [{ id: 'high', label: 'high', isDefault: true }] }],
      permissions: [{ id: 'full_access' as const, label: 'full', description: 'full' }]
    }
    const retry = await acceptSessionDelegate({ caller, request }, { sink, now: () => 1_700_000_000_600, resolveTarget })
    expect(retry).toMatchObject({
      status: 'accepted', taskId: first.taskId,
      target: { model: { id: 'default-a', providerId: 'up-a' }, effort: 'high' }
    })
    expect(resolved).toBe(resolutions)
    const { delegationId } = delegationReservation('parent', 'frozen')
    const completed = await completeDelegation(sink, delegationId, { conversationStore: () => new ConversationStore(dir), prepareTrustGate })
    expect(completed.outcome).toBe('done')
    const outbox = sink.handle.db.prepare("SELECT payload FROM orch_outbox WHERE kind='provider.run.start' AND run_id=?").get(first.taskId) as { payload: string }
    expect(parseRouting(JSON.parse(outbox.payload).body.inline, 'local')).toMatchObject({
      providerId: 'rotom', agentProfileId: 'rotom:default', modelId: 'default-a', modelProviderId: 'up-a', effort: 'high'
    })
  })

  it('launches the first delegated turn with only the task, frozen controls, no parent history or identity, and no elevation', async () => {
    const cwd = realpathSync(dir)
    const piProfile = 'pi:1111111111111111'
    const rotomProfile: PiAgentProfile = {
      id: 'rotom:default', label: 'Rotom', executable: '/usr/local/bin/rotom', providerId: 'rotom'
    }
    exec('session.create', 'create-launch-parent', {
      sessionKey: 'launch-parent', provider: 'pi', profile: piProfile, cwd, title: 'Parent secret title'
    })
    exec('run.submit', 'submit-launch-parent', {
      runId: 'launch-parent-run', sessionKey: 'launch-parent', provider: 'pi', profile: piProfile, cwd,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access',
      body: sink.bodyStore.prepareBody(JSON.stringify({
        modelId: 'parent-model', modelProviderId: 'parent-upstream', effort: 'medium', prompt: 'PARENT_HISTORY_UNIQUE_MARKER'
      }), false)
    })
    const resolveTarget = createDelegateTargetResolver({
      sink: () => sink,
      registry: () => ({
        describe: async () => [
          { id: 'rotom', label: 'Rotom', runtimeProvider: 'pi_rpc', transport: 'fixture', available: true, capabilities: { skills: 'none', mcp: 'none', commands: 'none', account: 'none' } }
        ] as ProviderDescriptor[],
        runControls: async (context) => ({
          providerId: context.providerId, mode: 'read', state: 'ready', observedAt: 1,
          data: {
            models: [{
              model: { id: 'rotom-model', providerId: 'rotom-upstream' }, label: 'Rotom Model',
              efforts: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high' }]
            }],
            permissions: [{ id: 'full_access' as const, label: 'full', description: 'full' }]
          }
        })
      }),
      profiles: { resolve: async (providerId, id) => providerId === 'rotom' && id === 'rotom:default' ? rotomProfile : undefined }
    })
    const task = 'CHILD_TASK_ONLY'
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'launch-parent', providerSessionKey: 'p-launch-parent', runId: 'launch-parent-run', hop: 0, grantId: '' },
      request: {
        clientRequestId: 'launch', task, title: '子任务', providerId: 'rotom', agentProfileId: 'rotom:default',
        model: { id: 'rotom-model', providerId: 'rotom-upstream' }, effort: 'high'
      }
    }, { sink, now: () => 1_700_000_000_700, resolveTarget })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const { delegationId } = delegationReservation('launch-parent', 'launch')
    const completed = await completeDelegation(sink, delegationId, { conversationStore: () => new ConversationStore(dir), prepareTrustGate })
    expect(completed.outcome).toBe('done')
    expect(sink.getRun(String(accepted.taskId))).toMatchObject({
      provider: 'rotom', profile: 'rotom:default', cwd, permissionMode: 'full_access', parentRunId: 'launch-parent-run'
    })
    exec('run.effect_result', 'dispatch-launch-child', { runId: String(accepted.taskId), step: 'admitted_and_dispatched' })
    const outbox = sink.handle.db.prepare("SELECT payload FROM orch_outbox WHERE kind='provider.run.start' AND run_id=?").get(String(accepted.taskId)) as { payload: string }
    const routing = parseRouting(JSON.parse(outbox.payload).body.inline, 'local')
    expect(routing).toMatchObject({
      providerId: 'rotom', agentProfileId: 'rotom:default', cwd, prompt: task,
      modelId: 'rotom-model', modelProviderId: 'rotom-upstream', effort: 'high',
      permissionMode: 'full_access', runtimeProvider: 'pi_rpc'
    })
    expect(JSON.stringify(routing)).not.toContain('PARENT_HISTORY_UNIQUE_MARKER')

    const previews: Array<{ id: string; target: unknown }> = []
    const sends: Array<Record<string, unknown>> = []
    const conversationService = new ConversationService({
      store: new ConversationStore(dir),
      resolveContinuationKey: async ({ providerId, agentProfileId }) => `${providerId}:${agentProfileId ?? ''}:key`,
      supportsHistoricalInput: () => true,
      startAppRun: routeMessageStart(async () => { throw new Error('message launch did not intercept start') })
    })
    const service = () => ({
      preview: async (id: string, target: unknown) => {
        previews.push({ id, target })
        return conversationService.preview(id, target)
      },
      send: async (request: Record<string, unknown>) => {
        sends.push(request)
        return conversationService.send(request)
      }
    }) as unknown as ConversationService
    const launched = await messageLaunch(sink, service)(String(accepted.taskId), routing)
    expect(launched).toBeDefined()
    const launch = launched!.launch!
    expect(previews).toHaveLength(1)
    expect(previews[0]).toMatchObject({
      id: accepted.sessionKey,
      target: {
        providerId: 'rotom', agentProfileId: 'rotom:default',
        model: { id: 'rotom-model', providerId: 'rotom-upstream' }, effort: 'high',
        permissionMode: 'full_access', runtimeProvider: 'pi_rpc'
      }
    })
    expect(sends).toHaveLength(1)
    expect(sends[0]).toMatchObject({
      conversationId: accepted.sessionKey, providerId: 'rotom', agentProfileId: 'rotom:default',
      prompt: task, model: { id: 'rotom-model', providerId: 'rotom-upstream' }, effort: 'high',
      permissionMode: 'full_access', runtimeProvider: 'pi_rpc', selectedItems: []
    })
    expect(JSON.stringify(sends[0])).not.toContain('PARENT_HISTORY_UNIQUE_MARKER')
    expect(JSON.stringify(sends[0])).not.toContain('launch-parent')
    expect(JSON.stringify(sends[0])).not.toContain('Parent secret title')

    expect(launch.request).toMatchObject({
      prompt: task, providerId: 'rotom', agentProfileId: 'rotom:default', cwd,
      expectedExternalSessionId: null, model: { id: 'rotom-model', providerId: 'rotom-upstream' },
      effort: 'high', permissionMode: 'full_access', runtimeProvider: 'pi_rpc'
    })
    expect(launch.managedConversation).toMatchObject({
      conversationId: accepted.sessionKey, ordinal: 1, resumeSessionId: null,
      target: { providerId: 'rotom', agentProfileId: 'rotom:default' }
    })
    expect(launch.managedConversation.historicalContext).toBeUndefined()
    expect(launch.managedConversation.liveHistory).toBeUndefined()
    expect(launch.managedConversation.historyItems).toBeUndefined()
    expect(launch.managedConversation.resumeFallback).toBeUndefined()
    expect(JSON.stringify(launch.request)).not.toContain('PARENT_HISTORY_UNIQUE_MARKER')
    expect(JSON.stringify(launch.request)).not.toContain('launch-parent')
    launch.started(String(accepted.taskId))
    launch.managedConversation.onProviderDispatchAttempt?.()
    await launch.managedConversation.onTerminal({ status: 'cancelled', finalItems: [] })
  })

  it('refuses to elevate the caller permission when a resolved target only supports a wider tier', async () => {
    exec('session.create', 'create-default-parent', {
      sessionKey: 'default-parent', provider: 'claude', profile: null, cwd: realpathSync(dir)
    })
    exec('run.submit', 'submit-default-parent', {
      runId: 'default-parent-run', sessionKey: 'default-parent', provider: 'claude', profile: null, cwd: realpathSync(dir),
      claimMode: 'immediate', permissionMode: 'default'
    })
    const resolveTarget = createDelegateTargetResolver({
      sink: () => sink,
      registry: () => ({
        describe: async () => [
          { id: 'rotom', label: 'Rotom', runtimeProvider: 'pi_rpc', transport: 'fixture', available: true, capabilities: { skills: 'none', mcp: 'none', commands: 'none', account: 'none' } }
        ] as ProviderDescriptor[],
        runControls: async (context) => ({
          providerId: context.providerId, mode: 'read', state: 'ready', observedAt: 1,
          data: {
            models: [{ model: { id: 'rotom-model', providerId: 'rotom-upstream' }, label: 'M', isDefault: true, efforts: [] }],
            permissions: [{ id: 'full_access' as const, label: 'full', description: 'full' }]
          }
        })
      }),
      profiles: { resolve: async (providerId, id) => providerId === 'rotom' && id === 'rotom:default'
        ? { id: 'rotom:default', label: 'Rotom', executable: '/usr/local/bin/rotom', providerId: 'rotom' }
        : undefined }
    })
    const result = await acceptSessionDelegate({
      caller: { sessionKey: 'default-parent', providerSessionKey: 'p-default-parent', runId: 'default-parent-run', hop: 0, grantId: '' },
      request: { clientRequestId: 'elevate-resolved', task: '提高权限', providerId: 'rotom' }
    }, { sink, now: () => 1_700_000_000_800, resolveTarget })
    expect(result).toMatchObject({ status: 'rejected', code: 'permission_mode_escalation_denied', availablePermissionModes: ['full_access'] })
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation WHERE parent_session_key=?').get('default-parent')).toMatchObject({ count: 0 })
  })

  it('refuses delegation when trust snapshot preparation is unavailable', async () => {
    const noTrust = await startDaemonInjectionService({
      authority: () => ({
        sink,
        subscribeHub: { commitSeq: 0, waitForWake: async () => undefined }
      })
    })
    try {
      const endpoint = (await noTrust.ensure({ providerId: 'claude', providerSessionKey: 'p-no-trust', sessionKey: 'parent' }))!
      const result = await call(endpoint.url!, endpoint.credential, 'scry_session_delegate', {
        clientRequestId: 'no-trust', task: '缺少可信快照时拒绝委派', providerId: 'claude'
      })
      expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
      expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation WHERE parent_session_key=?').get('parent')).toMatchObject({ count: 0 })
      expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_run WHERE parent_run_id=?').get('parent-run-id')).toMatchObject({ count: 0 })
    } finally {
      await noTrust.shutdown()
    }
  })

  it('survives a host restart without losing the accepted task or cancelling its first dispatch', async () => {
    const result = await rpc('scry_session_delegate', { clientRequestId: 'restart', task: '重启后仍在', providerId: 'claude' })
    const taskId = String(result.taskId)
    expect(preparedTrust).toContainEqual({ runId: taskId, provider: 'claude', cwd: dir })
    preparedTrust.length = 0
    sink.close()
    sink = EventSink.open({ userDataDir: dir })
    const row = sink.getDelegationByClientRequest('parent', 'restart')
    expect(row).toMatchObject({ stage: 'ready', firstRunId: taskId })
    const recovered = recoverOrchestrationOnStartup({ sink, leaseOwner: 'restart-test', now: Date.now() + 1_000 })
    expect(recovered.voidedProcessBoundEffects).toBe(0)
    expect(sink.getRun(taskId)).toMatchObject({ lifecycle: 'recorded', stopState: null, origin: 'agent' })
    const pendingStart = sink.handle.db.prepare("SELECT state FROM orch_outbox WHERE kind='provider.run.start' AND run_id=?").get(taskId) as { state: string }
    expect(pendingStart.state).toBe('pending')
    const pendingCreate = sink.handle.db.prepare("SELECT payload FROM orch_outbox WHERE kind='session.delegate.create' AND state='pending'").get() as { payload: string } | undefined
    expect(pendingCreate).toBeDefined()
    const { executeDelegationCreateEffect } = await import('./session-delegation')
    expect(await executeDelegationCreateEffect(sink, JSON.parse(pendingCreate!.payload), { prepareTrustGate })).toBe('done')
    expect(preparedTrust).toContainEqual({ runId: taskId, provider: 'claude', cwd: dir })
    expect(await new ConversationStore(dir).read(String(row?.childSessionKey))).toBeDefined()
  })

  it('retries a transient storage failure whose message mentions command instead of failing the delegation', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'transient-command', task: '瞬态错误按重试处理', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_000_900 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const { delegationId } = delegationReservation('parent', 'transient-command')
    class TransientCommandStore extends ConversationStore {
      failures = 1
      override async read(id: string) {
        if (this.failures > 0) {
          this.failures -= 1
          throw new Error('storage command timed out')
        }
        return super.read(id)
      }
    }
    const store = new TransientCommandStore(dir)
    const first = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate })
    expect(first.outcome).toBe('retry')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
    expect(sink.getDelegation(delegationId)?.failureReason).toBeNull()
    const retried = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate })
    expect(retried.outcome).toBe('done')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
  })

  it('retries a transient external task body read failure and then completes without discarding the draft', async () => {
    const task = 'A'.repeat(13_000)
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'transient-body', task, providerId: 'claude' }
    }, { sink, now: () => 1_700_000_000_920 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const { delegationId, childSessionKey } = delegationReservation('parent', 'transient-body')
    const stored = sink.handle.db.prepare('SELECT body FROM orch_p_delegation WHERE delegation_id=?').get(delegationId) as { body: string }
    expect((JSON.parse(stored.body) as { storage: string }).storage).toBe('external')
    const store = new ConversationStore(dir)
    const originalReadBody = sink.bodyStore.readBody.bind(sink.bodyStore)
    let failRead = true
    const spy = vi.spyOn(sink.bodyStore, 'readBody').mockImplementation((ref) => {
      if (failRead) {
        failRead = false
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' })
      }
      return originalReadBody(ref)
    })
    try {
      const first = await completeDelegation(sink, delegationId, {
        conversationStore: () => store, prepareTrustGate, attempts: 1
      })
      expect(first.outcome).toBe('retry')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
      expect(sink.getDelegation(delegationId)?.failureReason).toBeNull()
      expect(await store.read(childSessionKey)).not.toBeNull()
      const retried = await completeDelegation(sink, delegationId, {
        conversationStore: () => store, prepareTrustGate, attempts: 2
      })
      expect(retried.outcome).toBe('done')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
    } finally {
      spy.mockRestore()
    }
  })

  it('fails the delegation and discards its draft when transient body read failures exhaust the outbox attempt budget', async () => {
    const task = 'B'.repeat(13_000)
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'exhausted-body', task, providerId: 'claude' }
    }, { sink, now: () => 1_700_000_000_940 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const { delegationId, childSessionKey } = delegationReservation('parent', 'exhausted-body')
    const store = new ConversationStore(dir)
    const spy = vi.spyOn(sink.bodyStore, 'readBody').mockImplementation(() => {
      throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' })
    })
    try {
      const first = await completeDelegation(sink, delegationId, {
        conversationStore: () => store, prepareTrustGate, attempts: 1
      })
      expect(first.outcome).toBe('retry')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
      expect(await store.read(childSessionKey)).not.toBeNull()
      const exhausted = await completeDelegation(sink, delegationId, {
        conversationStore: () => store, prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })
      expect(exhausted.outcome).toBe('failed')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
      expect(sink.getDelegation(delegationId)?.failureReason).toContain('EIO')
      expect(await store.read(childSessionKey)).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })

  it('fails immediately on a corrupted external task body instead of retrying', async () => {
    const task = 'C'.repeat(13_000)
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'corrupt-body', task, providerId: 'claude' }
    }, { sink, now: () => 1_700_000_000_960 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const { delegationId, childSessionKey } = delegationReservation('parent', 'corrupt-body')
    const stored = sink.handle.db.prepare('SELECT body FROM orch_p_delegation WHERE delegation_id=?').get(delegationId) as { body: string }
    const body = JSON.parse(stored.body) as { storage: string; sha256: string; bytes: number; inline?: string }
    expect(body.storage).toBe('external')
    writeFileSync(sink.bodyStore.externalPath(body.sha256), 'tampered external body')
    const store = new ConversationStore(dir)
    const completed = await completeDelegation(sink, delegationId, {
      conversationStore: () => store, prepareTrustGate, attempts: 1
    })
    expect(completed.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(sink.getDelegation(delegationId)?.failureReason).toMatch(/mismatch/i)
    expect(await store.read(childSessionKey)).toBeNull()
  })

  it('discards a reused draft when completion permanently fails after an earlier transient attempt', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'reused-draft', task: '重试复用草稿后永久失败要清理', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_001_000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const { delegationId, childSessionKey } = delegationReservation('parent', 'reused-draft')
    const store = new ReusedDraftStore(dir)
    const first = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate })
    expect(first.outcome).toBe('retry')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
    const reserved = await store.read(childSessionKey)
    expect(reserved?.delegation).toMatchObject({ taskId: accepted.taskId, parentSessionKey: 'parent' })
    store.onRead = () => { exec('run.stop', 'stop-parent-during-retry', { runId: 'parent-run-id' }) }
    const second = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate })
    expect(second.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(sink.getDelegation(delegationId)?.failureReason).toContain('停止')
    expect(await store.read(childSessionKey)).toBeNull()
  })

  it('keeps a reused draft that a user changed before permanent completion failure', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'modified-draft', task: '用户已改动的草稿不能清理', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_001_100 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const { delegationId, childSessionKey } = delegationReservation('parent', 'modified-draft')
    const store = new ReusedDraftStore(dir)
    const first = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate })
    expect(first.outcome).toBe('retry')
    const renamed = await store.updateMetadata(childSessionKey, 0, { kind: 'rename', title: '用户改过的标题' })
    expect(renamed.revision).toBe(1)
    store.onRead = () => { exec('run.stop', 'stop-parent-after-rename', { runId: 'parent-run-id' }) }
    const second = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate })
    expect(second.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    const kept = await store.read(childSessionKey)
    expect(kept?.title).toBe('用户改过的标题')
    expect(kept?.delegation?.taskId).toBe(accepted.taskId)
  })

  it('fails the delegation when the reserved conversation id already belongs to another delegation', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'foreign-conversation', task: '占用冲突应终止', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_000_950 })
    expect(accepted).toMatchObject({ status: 'accepted' })
    const { delegationId, childSessionKey } = delegationReservation('parent', 'foreign-conversation')
    const other = delegationReservation('other-parent', 'other-request')
    const store = new ConversationStore(dir)
    await store.persist({
      version: 1,
      id: childSessionKey,
      cwd: dir,
      revision: 0,
      title: '占用同一子会话',
      bindings: [],
      turns: [],
      delegation: {
        taskId: other.firstRunId,
        parentSessionKey: 'other-parent',
        parentRunId: 'other-parent-run',
        commandId: 'session-delegation-other-command',
        intentHash: sha256Hex('other-intent'),
        providerId: 'claude',
        agentProfileId: null,
        permissionMode: 'full_access'
      }
    })
    const completed = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate })
    expect(completed.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(sink.getDelegation(delegationId)?.failureReason).toContain('冲突')
  })

  it('accepts a legacy session with a stored profile delegating to the same non-profile Provider through the fallback resolver', async () => {
    exec('session.create', 'legacy-codex', { sessionKey: 'legacy-codex', provider: 'codex', profile: 'work', cwd: dir })
    exec('run.submit', 'legacy-codex-run', {
      runId: 'legacy-codex-run-id', sessionKey: 'legacy-codex', provider: 'codex', profile: 'work', cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const caller = {
      sessionKey: 'legacy-codex', providerSessionKey: 'p-legacy-codex', runId: 'legacy-codex-run-id', hop: 0, grantId: ''
    }
    const accepted = await acceptSessionDelegate({
      caller,
      request: { clientRequestId: 'legacy-profile', task: '沿用默认配置委派', providerId: 'codex' }
    }, { sink, now: () => 1_700_000_001_200 })
    expect(accepted).toMatchObject({
      status: 'accepted',
      target: { providerId: 'codex', agentProfileId: null, runtimeProvider: 'codex_cli' }
    })
    const explicit = await acceptSessionDelegate({
      caller,
      request: { clientRequestId: 'legacy-explicit', task: '显式 Profile 应拒绝', providerId: 'codex', agentProfileId: 'work' }
    }, { sink, now: () => 1_700_000_001_210 })
    expect(explicit).toMatchObject({ status: 'rejected', code: 'provider_unavailable' })
    expect(explicit.status === 'rejected' && explicit.message).toContain('仅支持默认配置')
  })

  it('defaults a same-Provider Rotom delegation to rotom:default when the caller session has no stored profile', async () => {
    exec('session.create', 'rotom-null', { sessionKey: 'rotom-null', provider: 'rotom', profile: null, cwd: dir })
    exec('run.submit', 'rotom-null-run', {
      runId: 'rotom-null-run-id', sessionKey: 'rotom-null', provider: 'rotom', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'rotom-null', providerSessionKey: 'p-rotom-null', runId: 'rotom-null-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'rotom-null-profile', task: '默认 Rotom Profile', providerId: 'rotom' }
    }, { sink, now: () => 1_700_000_001_300 })
    expect(accepted).toMatchObject({
      status: 'accepted',
      target: { providerId: 'rotom', agentProfileId: 'rotom:default', runtimeProvider: 'pi_rpc' }
    })
  })

  it('still refuses a same-Provider Pi delegation when the caller session has no stored profile', async () => {
    exec('session.create', 'pi-null', { sessionKey: 'pi-null', provider: 'pi', profile: null, cwd: dir })
    exec('run.submit', 'pi-null-run', {
      runId: 'pi-null-run-id', sessionKey: 'pi-null', provider: 'pi', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const result = await acceptSessionDelegate({
      caller: { sessionKey: 'pi-null', providerSessionKey: 'p-pi-null', runId: 'pi-null-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'pi-null-profile', task: '缺少 Pi Profile', providerId: 'pi' }
    }, { sink, now: () => 1_700_000_001_350 })
    expect(result).toMatchObject({ status: 'rejected', code: 'provider_unavailable' })
    expect(result.status === 'rejected' && result.message).toContain('Pi 目标必须指定已登记的 Agent Profile')
  })

  it('fails a delegation whose reserved workspace disappears before conversation creation', async () => {
    const workspace = join(dir, 'delegation-workspace')
    mkdirSync(workspace)
    exec('session.create', 'gone-parent', { sessionKey: 'gone-parent', provider: 'claude', profile: null, cwd: workspace })
    exec('run.submit', 'gone-parent-run', {
      runId: 'gone-parent-run-id', sessionKey: 'gone-parent', provider: 'claude', profile: null, cwd: workspace,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'gone-parent', providerSessionKey: 'p-gone-parent', runId: 'gone-parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'gone-workspace', task: '目录消失后终止', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_001_400 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    rmSync(workspace, { recursive: true, force: true })
    const { delegationId } = delegationReservation('gone-parent', 'gone-workspace')
    const completed = await completeDelegation(sink, delegationId, {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate
    })
    expect(completed.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(sink.getDelegation(delegationId)?.failureReason).toMatch(/ENOENT|no such file/i)
  })

  it('fails a delegation with an invalid reserved conversation id instead of retrying', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'invalid-id', task: '无效子会话 ID', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_001_450 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const { delegationId } = delegationReservation('parent', 'invalid-id')
    sink.handle.db.prepare('UPDATE orch_p_delegation SET child_session_key=? WHERE delegation_id=?')
      .run('not-a-conversation-id', delegationId)
    const completed = await completeDelegation(sink, delegationId, {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate
    })
    expect(completed.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(sink.getDelegation(delegationId)?.failureReason).toContain('ID 无效')
  })

  it('retries transient creation failures without failing early, then converges and discards the draft when the outbox attempt budget is exhausted', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'exhausted', task: '重试耗尽后终止', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_001_500 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const { delegationId, childSessionKey } = delegationReservation('parent', 'exhausted')
    const store = new FlakyReadStore(dir)
    const first = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate, attempts: 1 })
    expect(first.outcome).toBe('retry')
    expect(await store.read(childSessionKey)).not.toBeNull()
    store.failReads = 1
    const beforeBudget = await completeDelegation(sink, delegationId, {
      conversationStore: () => store, prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS - 1
    })
    expect(beforeBudget.outcome).toBe('retry')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
    expect(sink.getDelegation(delegationId)?.failureReason).toBeNull()
    expect(await store.read(childSessionKey)).not.toBeNull()
    store.failReads = 1
    const exhausted = await completeDelegation(sink, delegationId, {
      conversationStore: () => store, prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
    })
    expect(exhausted.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(sink.getDelegation(delegationId)?.failureReason).toContain('storage command timed out')
    expect(await store.read(childSessionKey)).toBeNull()
  })

  it('converges through the outbox create-effect entry when the final attempt still fails transiently', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'effect-exhausted', task: 'effect 入口重试耗尽后终止', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_001_550 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const { delegationId, childSessionKey } = delegationReservation('parent', 'effect-exhausted')
    const store = new FlakyReadStore(dir)
    const payload = JSON.parse(JSON.stringify({ delegationId }))
    expect(await executeDelegationCreateEffect(sink, payload, {
      conversationStore: () => store, prepareTrustGate, attempts: 1
    })).toBe('retry')
    expect(await store.read(childSessionKey)).not.toBeNull()
    store.failReads = 1
    expect(await executeDelegationCreateEffect(sink, payload, {
      conversationStore: () => store, prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
    })).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(await store.read(childSessionKey)).toBeNull()
  })

  it('keeps capacity rejections retryable before the attempt budget and fails the delegation only at exhaustion', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'capacity', task: '容量拒绝先重试', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_001_600 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const { delegationId, childSessionKey } = delegationReservation('parent', 'capacity')
    const store = new ConversationStore(dir)
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete') {
        return { kind: 'rejected', reason: 'capacity_exceeded', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      const transient = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate, attempts: 1 })
      expect(transient.outcome).toBe('retry')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
      expect(sink.getDelegation(delegationId)?.failureReason).toBeNull()
      expect(await store.read(childSessionKey)).not.toBeNull()
      const exhausted = await completeDelegation(sink, delegationId, {
        conversationStore: () => store, prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })
      expect(exhausted.outcome).toBe('failed')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
      expect(await store.read(childSessionKey)).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps an unknown write retryable and does not claim a failure the store could not record', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'unknown-write', task: '写入未知不能当作失败', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_001_700 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const { delegationId } = delegationReservation('parent', 'unknown-write')
    const store = new ConversationStore(dir)
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete' || command.type === 'session.delegation.fail') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      const transient = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate, attempts: 1 })
      expect(transient.outcome).toBe('retry')
      const exhausted = await completeDelegation(sink, delegationId, {
        conversationStore: () => store, prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })
      expect(exhausted.outcome).toBe('retry')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
      expect(sink.getDelegation(delegationId)?.failureReason).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps the committed child draft and reports completion when another executor completes the delegation during a failure attempt', async () => {
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'interleaved', task: '并发完成不能误清已就绪草稿', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_002_000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const { delegationId, childSessionKey } = delegationReservation('parent', 'interleaved')
    class InterleavingStore extends ConversationStore {
      beforeFailure: (() => Promise<void>) | undefined
      override async read(id: string) {
        const hook = this.beforeFailure
        if (hook) {
          this.beforeFailure = undefined
          await hook()
          throw new Error('storage command timed out')
        }
        return super.read(id)
      }
    }
    const storeA = new InterleavingStore(dir)
    let otherOutcome: 'done' | 'retry' | 'failed' | undefined
    storeA.beforeFailure = async () => {
      otherOutcome = (await completeDelegation(sink, delegationId, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate
      })).outcome
    }
    const stale = await completeDelegation(sink, delegationId, {
      conversationStore: () => storeA, prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
    })
    expect(otherOutcome).toBe('done')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
    expect(stale.outcome).toBe('done')
    const kept = await new ConversationStore(dir).read(childSessionKey)
    expect(kept?.delegation?.taskId).toBe(accepted.taskId)
  })

  it('does not report a terminal failure when the failure command is fenced after a permanent creation error', async () => {
    const workspace = join(dir, 'fenced-workspace')
    mkdirSync(workspace)
    exec('session.create', 'fenced-parent', { sessionKey: 'fenced-parent', provider: 'claude', profile: null, cwd: workspace })
    exec('run.submit', 'fenced-parent-run', {
      runId: 'fenced-parent-run-id', sessionKey: 'fenced-parent', provider: 'claude', profile: null, cwd: workspace,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'fenced-parent', providerSessionKey: 'p-fenced-parent', runId: 'fenced-parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'fenced-fail', task: '失败记录写入未知时保留受理', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_001_800 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    rmSync(workspace, { recursive: true, force: true })
    const { delegationId } = delegationReservation('fenced-parent', 'fenced-fail')
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.fail') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      const completed = await completeDelegation(sink, delegationId, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate
      })
      expect(completed.outcome).toBe('retry')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
      expect(sink.getDelegation(delegationId)?.failureReason).toBeNull()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('F37: unaccepted delegation external task body cleanup', () => {
  const ACCEPTED_CALLER = {
    sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: ''
  }

  function createDefaultPermissionParent() {
    exec('session.create', 'default-parent', { sessionKey: 'default-parent', provider: 'claude', profile: null, cwd: dir })
    exec('run.submit', 'default-parent-run', {
      runId: 'default-parent-run-id', sessionKey: 'default-parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', permissionMode: 'default'
    })
    return { sessionKey: 'default-parent', providerSessionKey: 'p-default', runId: 'default-parent-run-id', hop: 0, grantId: '' }
  }

  function fullAccessTarget(): SessionDelegateTargetResolution {
    return {
      ok: true,
      target: {
        providerId: 'claude',
        agentProfileId: null,
        runtimeProvider: null,
        permissionMode: 'full_access',
        cwd: dir,
        workspaceKey: workspaceKeyForCwd(dir)
      }
    }
  }

  it('erases the external task body when acceptance is rejected after it was materialized', async () => {
    const caller = createDefaultPermissionParent()
    const task = 'R'.repeat(9_000)
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const result = await acceptSessionDelegate(
      { caller, request: { clientRequestId: 'rejected-body', task, providerId: 'claude' } },
      { sink, now: () => 1_700_000_000_700, resolveTarget: () => fullAccessTarget() }
    )
    expect(result).toMatchObject({ status: 'rejected', code: 'permission_mode_escalation_denied' })
    expect(sink.getDelegationByClientRequest('default-parent', 'rejected-body')).toBeUndefined()
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(false)
  })

  it('erases the external task body when a retried request resolves as a rejected duplicate', async () => {
    const caller = createDefaultPermissionParent()
    const task = 'D'.repeat(9_000)
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const request = { clientRequestId: 'rejected-duplicate', task, providerId: 'claude' }
    const deps = { sink, now: () => 1_700_000_000_800, resolveTarget: () => fullAccessTarget() }

    const first = await acceptSessionDelegate({ caller, request }, deps)
    expect(first).toMatchObject({ status: 'rejected', code: 'permission_mode_escalation_denied' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(false)

    const retry = await acceptSessionDelegate({ caller, request }, deps)
    expect(retry).toMatchObject({ status: 'rejected', code: 'permission_mode_escalation_denied' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(false)
  })

  it('keeps the shared external body when a concurrent retry reuses an accepted delegation', async () => {
    const task = 'C'.repeat(9_000)
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const releases: Array<() => void> = []
    const resolveTarget = (): Promise<SessionDelegateTargetResolution> => new Promise((resolve) => {
      releases.push(() => resolve(fullAccessTarget()))
    })
    const request = { clientRequestId: 'accepted-duplicate', task, providerId: 'claude' }
    const first = acceptSessionDelegate({ caller: ACCEPTED_CALLER, request }, { sink, now: () => 1_700_000_001_000, resolveTarget })
    const second = acceptSessionDelegate({ caller: ACCEPTED_CALLER, request }, { sink, now: () => 1_700_000_001_100, resolveTarget })
    expect(releases).toHaveLength(2)

    releases[0]!()
    const firstResult = await first
    expect(firstResult).toMatchObject({ status: 'accepted' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)

    releases[1]!()
    const secondResult = await second
    expect(secondResult).toMatchObject({
      status: 'accepted',
      taskId: (firstResult as { taskId?: string }).taskId,
      sessionKey: (firstResult as { sessionKey?: string }).sessionKey,
      runId: (firstResult as { runId?: string }).runId
    })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
    expect((firstResult as { taskId?: string }).taskId).toBeTruthy()
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation').get()).toMatchObject({ count: 1 })
  })

  it('erases an unreferenced external body when the sink answers with a rejected duplicate receipt', async () => {
    const task = 'X'.repeat(9_000)
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') {
        return {
          kind: 'duplicate',
          receipt: {
            commandId: command.commandId,
            actor: command.actor,
            type: command.type,
            payloadSha256: command.payloadSha256,
            acceptedAt: command.at,
            status: 'rejected',
            reason: 'rate_limited',
            result: { code: 'rate_limited', message: '重复请求已被拒绝' },
            resultSeq: null,
            principal: command.actor,
            via: null,
            actorRunId: null
          }
        } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      const result = await acceptSessionDelegate(
        { caller: ACCEPTED_CALLER, request: { clientRequestId: 'duplicate-rejected', task, providerId: 'claude' } },
        { sink, now: () => 1_700_000_001_250 }
      )
      expect(result).toMatchObject({ status: 'rejected', code: 'rate_limited' })
      expect(sink.bodyStore.hasExternalBody(sha)).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('erases an unreferenced external body when an accepted duplicate receipt has no surviving delegation row', async () => {
    const task = 'Z'.repeat(9_000)
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') {
        return {
          kind: 'duplicate',
          receipt: {
            commandId: command.commandId,
            actor: command.actor,
            type: command.type,
            payloadSha256: command.payloadSha256,
            acceptedAt: command.at,
            status: 'accepted',
            reason: null,
            result: null,
            resultSeq: 7,
            principal: command.actor,
            via: null,
            actorRunId: null
          }
        } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      const result = await acceptSessionDelegate(
        { caller: ACCEPTED_CALLER, request: { clientRequestId: 'duplicate-accepted-missing', task, providerId: 'claude' } },
        { sink, now: () => 1_700_000_001_275 }
      )
      expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
      expect(sink.bodyStore.hasExternalBody(sha)).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps an external body shared with an accepted delegation when another request with the same task is rejected', async () => {
    const task = 'S'.repeat(9_000)
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const accepted = await acceptSessionDelegate(
      { caller: ACCEPTED_CALLER, request: { clientRequestId: 'shared-owner', task, providerId: 'claude' } },
      { sink, now: () => 1_700_000_001_200 }
    )
    expect(accepted).toMatchObject({ status: 'accepted' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)

    const caller = createDefaultPermissionParent()
    const rejected = await acceptSessionDelegate(
      { caller, request: { clientRequestId: 'shared-rejected', task, providerId: 'claude' } },
      { sink, now: () => 1_700_000_001_300, resolveTarget: () => fullAccessTarget() }
    )
    expect(rejected).toMatchObject({ status: 'rejected', code: 'permission_mode_escalation_denied' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
  })

  it('keeps the external body across an idempotent retry of an accepted delegation', async () => {
    const task = 'K'.repeat(9_000)
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const request = { clientRequestId: 'accepted-retry', task, providerId: 'claude' }
    const first = await acceptSessionDelegate(
      { caller: ACCEPTED_CALLER, request },
      { sink, now: () => 1_700_000_001_400 }
    )
    expect(first).toMatchObject({ status: 'accepted' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)

    const retry = await acceptSessionDelegate(
      { caller: ACCEPTED_CALLER, request },
      { sink, now: () => 1_700_000_001_500 }
    )
    expect(retry).toMatchObject({ status: 'accepted', taskId: (first as { taskId?: string }).taskId })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)

    const { delegationId } = delegationReservation('parent', 'accepted-retry')
    const completed = await completeDelegation(sink, delegationId, {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate
    })
    expect(completed.outcome).toBe('done')
  })

  it('keeps the prepared external body when the orchestration write outcome is unknown', async () => {
    const otherDir = mkdtempSync(join(tmpdir(), 'scry-delegate-unknown-'))
    let failCommit = false
    const unknownSink = EventSink.open({
      userDataDir: otherDir,
      beforeCommitHook: () => {
        if (failCommit) throw new Error('SQLITE_IOERR simulated commit failure')
      }
    })
    try {
      const run = (type: string, commandId: string, payload: Record<string, unknown>): void => {
        const result = unknownSink.execute({
          type, commandId, actor: 'user:local', scope: 'local', at: 1_700_000_001_600,
          payload, payloadSha256: sha256Hex(canonicalJson(payload))
        } as never)
        expect(result.kind).toBe('accepted')
      }
      run('session.create', 'unknown-parent', {
        sessionKey: 'unknown-parent', provider: 'claude', profile: null, cwd: otherDir, title: 'Parent'
      })
      run('run.submit', 'unknown-parent-run', {
        runId: 'unknown-parent-run-id', sessionKey: 'unknown-parent', provider: 'claude', profile: null, cwd: otherDir,
        claimMode: 'immediate', permissionMode: 'full_access'
      })
      const caller = {
        sessionKey: 'unknown-parent', providerSessionKey: 'p-unknown', runId: 'unknown-parent-run-id', hop: 0, grantId: ''
      }
      const task = 'U'.repeat(9_000)
      const sha = sha256Hex(Buffer.from(task, 'utf8'))

      failCommit = true
      const fencedByThrow = await acceptSessionDelegate(
        { caller, request: { clientRequestId: 'indeterminate-write', task, providerId: 'claude' } },
        { sink: unknownSink, now: () => 1_700_000_001_700 }
      )
      expect(fencedByThrow).toMatchObject({ status: 'rejected' })
      expect(unknownSink.isWriteIndeterminate()).toBe(true)
      expect(unknownSink.bodyStore.hasExternalBody(sha)).toBe(true)
    } finally {
      unknownSink.close()
      rmSync(otherDir, { recursive: true, force: true })
    }
  })

  it('keeps the prepared external body when execute reports an indeterminate write rejection', async () => {
    const task = 'W'.repeat(9_000)
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      const result = await acceptSessionDelegate(
        { caller: ACCEPTED_CALLER, request: { clientRequestId: 'indeterminate-decision', task, providerId: 'claude' } },
        { sink, now: () => 1_700_000_001_900 }
      )
      expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
      expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('F31: session deletion during an in-flight delegation create', () => {
  it('keeps the running task body, discards the created draft, and erases only after terminal settlement', async () => {
    const task = 'I'.repeat(9_000)
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'inflight-delete', task, providerId: 'claude' }
    }, { sink, now: () => 1_700_000_063_000, prepareTrustGate })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', 'inflight-delete')
    const effect = claimNextEffect({
      db: sink.handle.db, owner: 'owner', now: 1_700_000_063_100, kind: 'session.delegate.create'
    }).effect!
    expect(effect).toBeDefined()

    let releaseRead!: () => void
    let readStarted!: () => void
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve })
    const started = new Promise<void>((resolve) => { readStarted = resolve })
    let blocked = false
    class BlockingStore extends ConversationStore {
      override async read(id: string) {
        if (id === reserved.childSessionKey && !blocked) {
          blocked = true
          readStarted()
          await readGate
        }
        return super.read(id)
      }
    }
    const store = new BlockingStore(dir)
    const completion = completeDelegation(sink, reserved.delegationId, {
      conversationStore: () => store, prepareTrustGate, attempts: 0
    })
    await started
    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_063_200 }).status)
      .toBe('deleted')
    expect(sink.getDelegation(reserved.delegationId)).toBeUndefined()
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)

    releaseRead()
    expect((await completion).outcome).toBe('failed')
    expect(await store.read(reserved.childSessionKey)).toBeNull()
    expect(sink.getSession(reserved.childSessionKey)).toBeUndefined()
    expect(sink.getRun(reserved.firstRunId)).toBeUndefined()
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)

    expect(failEffect({
      db: sink.handle.db, effectId: effect.effectId, owner: 'owner', now: 1_700_000_063_300, reason: 'dispatch_failed'
    })).toBe(true)
    expect(resumeBodyErasure(sink.handle.db, sink.bodyStore)).toMatchObject({ erased: 1 })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(false)
    expect(sink.handle.db.prepare('SELECT * FROM orch_body_erase').all()).toEqual([])
  })
})

describe('F20: parent deletion cleans the created draft without touching live conversations', () => {
  const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
  const OWNER = 'daemon:f20-test'

  function rejectCompleteRetryable() {
    const original = sink.execute.bind(sink)
    return vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete') {
        return { kind: 'rejected', reason: 'capacity_exceeded', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return original(command, extras)
    })
  }

  async function createRetryingDraft(clientRequestId: string, store: ConversationStore) {
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId, task: '父删除后的草稿清理', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_070_000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', clientRequestId)
    const claimed = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: 1_700_000_070_100, kind: 'session.delegate.create'
    }).effect!
    expect(claimed).toBeDefined()
    expect(JSON.parse(claimed.payload)).toMatchObject({ clientRequestId })
    const spy = rejectCompleteRetryable()
    try {
      const first = await executeDelegationCreateEffect(sink, JSON.parse(claimed.payload), {
        conversationStore: () => store, prepareTrustGate, attempts: 1
      })
      expect(first).toBe('retry')
    } finally {
      spy.mockRestore()
    }
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'accepted' })
    expect(await store.read(reserved.childSessionKey)).not.toBeNull()
    return { reserved, claimed }
  }

  it('discards the draft when the parent is deleted before a running effect retries', async () => {
    const store = new ConversationStore(dir)
    const { reserved, claimed } = await createRetryingDraft('delete-before-retry', store)
    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_070_200 }).status)
      .toBe('deleted')
    expect(sink.getDelegation(reserved.delegationId)).toBeUndefined()
    expect(await store.read(reserved.childSessionKey)).not.toBeNull()

    const retried = await executeDelegationCreateEffect(sink, JSON.parse(claimed.payload), {
      conversationStore: () => store, prepareTrustGate, attempts: 2
    })
    expect(retried).toBe('failed')
    expect(await new ConversationStore(dir).read(reserved.childSessionKey)).toBeNull()
    expect(sink.getSession(reserved.childSessionKey)).toBeUndefined()
    expect(sink.getRun(reserved.firstRunId)).toBeUndefined()
  })

  it('discards the draft when the parent is deleted while a retryable completion is being recorded', async () => {
    const store = new ConversationStore(dir)
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'delete-during-completion', task: '完成拒绝时父会话被删除', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_071_000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', 'delete-during-completion')
    const original = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete') {
        expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_071_100 }).status)
          .toBe('deleted')
        return { kind: 'rejected', reason: 'capacity_exceeded', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return original(command, extras)
    })
    let outcome: string
    try {
      outcome = await executeDelegationCreateEffect(sink, {
        delegationId: reserved.delegationId,
        parentSessionKey: 'parent',
        parentRunId: 'parent-run-id',
        childSessionKey: reserved.childSessionKey,
        firstRunId: reserved.firstRunId,
        clientRequestId: 'delete-during-completion'
      }, { conversationStore: () => store, prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS })
    } finally {
      spy.mockRestore()
    }
    expect(outcome).toBe('failed')
    expect(await new ConversationStore(dir).read(reserved.childSessionKey)).toBeNull()
  })

  it('discards the pending draft after parent deletion prunes the pending create effect', async () => {
    const store = new ConversationStore(dir)
    const { reserved, claimed } = await createRetryingDraft('delete-pending-pruned', store)
    const gate = createOutboxGate(() => sink.handle.db)
    expect(gate.retry(claimed.effectId, OWNER, 1_700_000_072_000, 'effect_retry').status).toBe('retry')
    expect(sink.handle.db.prepare('SELECT state FROM orch_outbox WHERE effect_id=?').get(claimed.effectId)).toMatchObject({ state: 'pending' })

    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_072_100 }).status)
      .toBe('deleted')
    expect(sink.getDelegation(reserved.delegationId)).toBeUndefined()
    expect(sink.handle.db.prepare("SELECT COUNT(*) AS count FROM orch_outbox WHERE kind='session.delegate.create'").get())
      .toMatchObject({ count: 0 })
    expect(await store.read(reserved.childSessionKey)).not.toBeNull()

    const replay = await executeDelegationCreateEffect(sink, JSON.parse(claimed.payload), {
      conversationStore: () => store, prepareTrustGate, attempts: 2
    })
    expect(replay).toBe('failed')
    expect(await new ConversationStore(dir).read(reserved.childSessionKey)).toBeNull()
  })

  it('cleans the draft from the durable deletion record without replaying the effect identity', async () => {
    const store = new ConversationStore(dir)
    const { reserved, claimed } = await createRetryingDraft('durable-record-only', store)
    const gate = createOutboxGate(() => sink.handle.db)
    expect(gate.retry(claimed.effectId, OWNER, 1_700_000_072_500, 'effect_retry').status).toBe('retry')
    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_072_600 }).status)
      .toBe('deleted')

    const completed = await completeDelegation(sink, reserved.delegationId, {
      conversationStore: () => store, prepareTrustGate, attempts: 2
    })
    expect(completed.outcome).toBe('failed')
    expect(await new ConversationStore(dir).read(reserved.childSessionKey)).toBeNull()
    expect(readDelegationDraftCleanupsInDb(sink.handle.db)).toEqual([])
  })

  it('converges a pruned pending create draft across restart without resurrecting the child', async () => {
    const store = new ConversationStore(dir)
    const { reserved, claimed } = await createRetryingDraft('restart-pending-pruned', store)
    const gate = createOutboxGate(() => sink.handle.db)
    expect(gate.retry(claimed.effectId, OWNER, 1_700_000_073_000, 'effect_retry').status).toBe('retry')
    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_073_100 }).status)
      .toBe('deleted')
    expect(readDelegationDraftCleanupsInDb(sink.handle.db)).toEqual([expect.objectContaining({
      childSessionKey: reserved.childSessionKey, taskId: reserved.firstRunId
    })])
    expect(await store.read(reserved.childSessionKey)).not.toBeNull()

    sink.close()
    sink = EventSink.open({ userDataDir: dir })
    const restarted = new ConversationStore(dir)
    const summary = await resumeDelegationDraftCleanup(sink, { conversationStore: () => restarted })
    expect(summary).toEqual({ cleaned: 1, kept: 0, deferred: 0 })
    expect(await restarted.read(reserved.childSessionKey)).toBeNull()
    expect(readDelegationDraftCleanupsInDb(sink.handle.db)).toEqual([])
    expect(sink.getSession(reserved.childSessionKey)).toBeUndefined()
    expect(sink.getRun(reserved.firstRunId)).toBeUndefined()
  })

  it('keeps a user-edited delegated draft and clears only its cleanup record', async () => {
    const store = new ConversationStore(dir)
    const { reserved, claimed } = await createRetryingDraft('edited-draft-preserved', store)
    const draft = (await store.read(reserved.childSessionKey))!
    await store.persist({ ...draft, revision: 1, title: '用户已接管的草稿' })
    const gate = createOutboxGate(() => sink.handle.db)
    expect(gate.retry(claimed.effectId, OWNER, 1_700_000_074_000, 'effect_retry').status).toBe('retry')
    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_074_100 }).status)
      .toBe('deleted')

    const summary = await resumeDelegationDraftCleanup(sink, { conversationStore: () => store })
    expect(summary).toEqual({ cleaned: 0, kept: 1, deferred: 0 })
    expect((await new ConversationStore(dir).read(reserved.childSessionKey))?.title).toBe('用户已接管的草稿')
    expect(readDelegationDraftCleanupsInDb(sink.handle.db)).toEqual([])
  })

  it('keeps an external conversation that reuses the reserved child id', async () => {
    const store = new ConversationStore(dir)
    const { reserved, claimed } = await createRetryingDraft('external-id-preserved', store)
    const draft = (await store.read(reserved.childSessionKey))!
    const { delegation: _delegation, ...external } = draft
    await store.persist({ ...external, title: '外部会话' })
    const gate = createOutboxGate(() => sink.handle.db)
    expect(gate.retry(claimed.effectId, OWNER, 1_700_000_075_000, 'effect_retry').status).toBe('retry')
    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_075_100 }).status)
      .toBe('deleted')

    const summary = await resumeDelegationDraftCleanup(sink, { conversationStore: () => store })
    expect(summary).toEqual({ cleaned: 0, kept: 1, deferred: 0 })
    expect((await new ConversationStore(dir).read(reserved.childSessionKey))?.title).toBe('外部会话')
  })

  it('keeps a live delegated child after parent deletion and never records its draft for cleanup', async () => {
    const store = new ConversationStore(dir)
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'live-child-preserved', task: '已完成建档的子会话', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_076_000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', 'live-child-preserved')
    expect(await completeDelegation(sink, reserved.delegationId, {
      conversationStore: () => store, prepareTrustGate
    })).toMatchObject({ outcome: 'done' })
    expect(sink.getSession(reserved.childSessionKey)).toBeDefined()
    expect(await store.read(reserved.childSessionKey)).not.toBeNull()

    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_076_100 }).status)
      .toBe('deleted')
    expect(readDelegationDraftCleanupsInDb(sink.handle.db)).toEqual([])
    const summary = await resumeDelegationDraftCleanup(sink, { conversationStore: () => store })
    expect(summary).toEqual({ cleaned: 0, kept: 0, deferred: 0 })
    expect(await new ConversationStore(dir).read(reserved.childSessionKey)).not.toBeNull()
  })
})

describe('F3: delegation request lookup before reserved identity conflicts', () => {
  const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }

  function fullAccessTarget(): SessionDelegateTargetResolution {
    return {
      ok: true,
      target: {
        providerId: 'claude',
        agentProfileId: null,
        runtimeProvider: 'claude_sdk',
        permissionMode: 'full_access',
        cwd: dir,
        workspaceKey: workspaceKeyForCwd(dir)
      }
    }
  }

  function deferredTargets(): {
    resolveTarget: () => Promise<SessionDelegateTargetResolution>
    release: (index: number) => void
    pending: () => number
  } {
    const releases: Array<() => void> = []
    return {
      resolveTarget: () => new Promise((resolve) => { releases.push(() => resolve(fullAccessTarget())) }),
      release: (index) => { releases[index]!() },
      pending: () => releases.length
    }
  }

  it('reports command_payload_conflict when a concurrent same-key retry changes the task content', async () => {
    const targets = deferredTargets()
    const first = acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'concurrent-conflict', task: '任务一', providerId: 'claude' } },
      { sink, now: () => 1_700_000_010_000, resolveTarget: targets.resolveTarget }
    )
    const second = acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'concurrent-conflict', task: '任务二', providerId: 'claude' } },
      { sink, now: () => 1_700_000_010_100, resolveTarget: targets.resolveTarget }
    )
    expect(targets.pending()).toBe(2)
    targets.release(0)
    expect(await first).toMatchObject({ status: 'accepted', stage: 'accepted' })
    targets.release(1)
    expect(await second).toMatchObject({ status: 'rejected', code: 'command_payload_conflict' })
    const { delegationId, firstRunId } = delegationReservation('parent', 'concurrent-conflict')
    expect(sink.getDelegation(delegationId)).toMatchObject({ firstRunId, stage: 'accepted' })
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation').get()).toMatchObject({ count: 1 })
  })

  it('returns the original accepted task when a concurrent same-key retry repeats the task under a rotated provider key', async () => {
    const targets = deferredTargets()
    const request = { clientRequestId: 'concurrent-replay', task: '同一任务只执行一次', providerId: 'claude' }
    const first = acceptSessionDelegate(
      { caller: CALLER, request },
      { sink, now: () => 1_700_000_010_200, resolveTarget: targets.resolveTarget }
    )
    const second = acceptSessionDelegate(
      { caller: { ...CALLER, providerSessionKey: 'p-parent-rotated' }, request },
      { sink, now: () => 1_700_000_010_300, resolveTarget: targets.resolveTarget }
    )
    expect(targets.pending()).toBe(2)
    targets.release(0)
    const firstResult = await first
    expect(firstResult).toMatchObject({ status: 'accepted' })
    targets.release(1)
    expect(await second).toMatchObject({
      status: 'accepted',
      taskId: (firstResult as { taskId?: string }).taskId,
      sessionKey: (firstResult as { sessionKey?: string }).sessionKey,
      runId: (firstResult as { runId?: string }).runId,
      clientRequestId: 'concurrent-replay'
    })
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation').get()).toMatchObject({ count: 1 })
  })

  it('keeps the shared external task body when a concurrent retry with the same task changes the title', async () => {
    const task = 'S'.repeat(9_000)
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const targets = deferredTargets()
    const first = acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'concurrent-title-conflict', task, providerId: 'claude' } },
      { sink, now: () => 1_700_000_010_400, resolveTarget: targets.resolveTarget }
    )
    const second = acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'concurrent-title-conflict', task, title: '另一个标题', providerId: 'claude' } },
      { sink, now: () => 1_700_000_010_500, resolveTarget: targets.resolveTarget }
    )
    expect(targets.pending()).toBe(2)
    targets.release(0)
    expect(await first).toMatchObject({ status: 'accepted' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
    targets.release(1)
    expect(await second).toMatchObject({ status: 'rejected', code: 'command_payload_conflict' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation').get()).toMatchObject({ count: 1 })
  })

  it('erases only the conflicting retry body when a concurrent retry changes the task', async () => {
    const firstTask = 'A'.repeat(9_000)
    const secondTask = 'B'.repeat(9_000)
    const firstSha = sha256Hex(Buffer.from(firstTask, 'utf8'))
    const secondSha = sha256Hex(Buffer.from(secondTask, 'utf8'))
    const targets = deferredTargets()
    const first = acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'concurrent-body-conflict', task: firstTask, providerId: 'claude' } },
      { sink, now: () => 1_700_000_010_600, resolveTarget: targets.resolveTarget }
    )
    const second = acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'concurrent-body-conflict', task: secondTask, providerId: 'claude' } },
      { sink, now: () => 1_700_000_010_700, resolveTarget: targets.resolveTarget }
    )
    expect(targets.pending()).toBe(2)
    targets.release(0)
    expect(await first).toMatchObject({ status: 'accepted' })
    expect(sink.bodyStore.hasExternalBody(firstSha)).toBe(true)
    targets.release(1)
    expect(await second).toMatchObject({ status: 'rejected', code: 'command_payload_conflict' })
    expect(sink.bodyStore.hasExternalBody(firstSha)).toBe(true)
    expect(sink.bodyStore.hasExternalBody(secondSha)).toBe(false)
  })

  it('still rejects a new request whose reserved child identity is already taken by another session', async () => {
    const { childSessionKey } = delegationReservation('parent', 'reserved-taken')
    expect(exec('session.create', 'taken-child-session', {
      sessionKey: childSessionKey, provider: 'claude', profile: null, cwd: dir, title: '已占用'
    }).kind).toBe('accepted')
    const result = await acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'reserved-taken', task: '预留身份被占用', providerId: 'claude' } },
      { sink, now: () => 1_700_000_010_800 }
    )
    expect(result).toMatchObject({ status: 'rejected', code: 'duplicate_client_request_id' })
    expect(sink.getDelegationByClientRequest('parent', 'reserved-taken')).toBeUndefined()
  })
})

describe('F47: failed delegation recovery cleans orphaned child drafts', () => {
  const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }

  function failRowDirect(delegationId: string, reason = 'provider_unavailable') {
    const payload = { delegationId, reason }
    return sink.execute({
      type: 'session.delegation.fail',
      commandId: `session-delegation-fail:${delegationId}`,
      actor: 'system',
      scope: 'system',
      at: 1_700_000_020_000,
      payload,
      payloadSha256: sha256Hex(canonicalJson(payload))
    } as never)
  }

  it('discards a matching draft when a restarted create effect replays a failed delegation', async () => {
    const accepted = await acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'failed-recovery', task: '失败后恢复清理草稿', providerId: 'claude' } },
      { sink, now: () => 1_700_000_020_100 }
    )
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const { delegationId, childSessionKey } = delegationReservation('parent', 'failed-recovery')
    const store = new ReusedDraftStore(dir)
    const first = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate, attempts: 1 })
    expect(first.outcome).toBe('retry')
    expect(await store.read(childSessionKey)).not.toBeNull()
    expect(failRowDirect(delegationId).kind).toBe('accepted')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(await new ConversationStore(dir).read(childSessionKey)).not.toBeNull()

    sink.close()
    sink = EventSink.open({ userDataDir: dir })
    recoverOrchestrationOnStartup({ sink, leaseOwner: 'failed-recovery-test', now: Date.now() + 1_000 })
    const effect = sink.handle.db.prepare("SELECT payload FROM orch_outbox WHERE kind='session.delegate.create'").get() as { payload: string }
    expect(await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate
    })).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
    expect(await new ConversationStore(dir).read(childSessionKey)).toBeNull()
  })

  it('keeps a user-modified draft when replaying a failed delegation', async () => {
    const accepted = await acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'failed-recovery-modified', task: '用户改动的草稿要保留', providerId: 'claude' } },
      { sink, now: () => 1_700_000_020_200 }
    )
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const { delegationId, childSessionKey } = delegationReservation('parent', 'failed-recovery-modified')
    const store = new ReusedDraftStore(dir)
    expect((await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate, attempts: 1 })).outcome).toBe('retry')
    const renamed = await store.updateMetadata(childSessionKey, 0, { kind: 'rename', title: '用户改过的标题' })
    expect(renamed.revision).toBe(1)
    expect(failRowDirect(delegationId).kind).toBe('accepted')
    const replayed = await completeDelegation(sink, delegationId, { conversationStore: () => new ConversationStore(dir), prepareTrustGate })
    expect(replayed.outcome).toBe('failed')
    const kept = await new ConversationStore(dir).read(childSessionKey)
    expect(kept?.title).toBe('用户改过的标题')
    expect(kept?.delegation?.taskId).toBe(accepted.taskId)
  })

  it('keeps a draft owned by another delegation when replaying a failed delegation', async () => {
    const accepted = await acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'failed-recovery-foreign', task: '别人的草稿不能清理', providerId: 'claude' } },
      { sink, now: () => 1_700_000_020_300 }
    )
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const { delegationId, childSessionKey } = delegationReservation('parent', 'failed-recovery-foreign')
    const other = delegationReservation('other-parent', 'other-request')
    const store = new ConversationStore(dir)
    await store.persist({
      version: 1,
      id: childSessionKey,
      cwd: dir,
      revision: 0,
      title: '其他委派草稿',
      bindings: [],
      turns: [],
      delegation: {
        taskId: other.firstRunId,
        parentSessionKey: 'other-parent',
        parentRunId: 'other-parent-run',
        commandId: 'session-delegation-other-command',
        intentHash: sha256Hex('other-intent'),
        providerId: 'claude',
        agentProfileId: null,
        permissionMode: 'full_access'
      }
    })
    expect(failRowDirect(delegationId).kind).toBe('accepted')
    const replayed = await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate })
    expect(replayed.outcome).toBe('failed')
    expect((await store.read(childSessionKey))?.title).toBe('其他委派草稿')
  })

  it('discards the earlier draft when the conversation store factory fails on the final attempt', async () => {
    const accepted = await acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'factory-final', task: '工厂失效时清理已有草稿', providerId: 'claude' } },
      { sink, now: () => 1_700_000_020_400 }
    )
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const { delegationId, childSessionKey } = delegationReservation('parent', 'factory-final')
    const store = new ReusedDraftStore(dir)
    expect((await completeDelegation(sink, delegationId, { conversationStore: () => store, prepareTrustGate, attempts: 1 })).outcome).toBe('retry')
    expect(await new ConversationStore(dir).read(childSessionKey)).not.toBeNull()
    const exhausted = await completeDelegation(sink, delegationId, {
      conversationStore: () => { throw new Error('conversation_store_unavailable') },
      prepareTrustGate,
      attempts: OUTBOX_MAX_ATTEMPTS
    })
    expect(exhausted.outcome).toBe('failed')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed', failureReason: 'conversation_store_unavailable' })
    expect(await new ConversationStore(dir).read(childSessionKey)).toBeNull()
  })
})

describe('F52/F53: external run body cleanup when delegation completion is not accepted', () => {
  const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
  const LONG_TASK = 'R'.repeat(8_500)

  function captureRunBodies() {
    const captured: Array<ReturnType<typeof sink.bodyStore.prepareBody>> = []
    const original = sink.bodyStore.prepareBody.bind(sink.bodyStore)
    const spy = vi.spyOn(sink.bodyStore, 'prepareBody').mockImplementation((content, external) => {
      const body = original(content, external)
      if (typeof content === 'string' && content.includes('"prompt"')) captured.push(body)
      return body
    })
    return { captured, restore: () => spy.mockRestore() }
  }

  class StopParentOnPersistStore extends ConversationStore {
    stopped = false
    override async persist(conversation: Parameters<ConversationStore['persist']>[0], exclusive = false) {
      await super.persist(conversation, exclusive)
      if (!this.stopped) {
        this.stopped = true
        expect(exec('run.stop', 'stop-parent-after-draft', { runId: 'parent-run-id' }).kind).toBe('accepted')
      }
    }
  }

  async function acceptLong(clientRequestId: string): Promise<string> {
    const accepted = await acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId, task: LONG_TASK, providerId: 'claude' } },
      { sink, now: () => 1_700_000_030_000 }
    )
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    return delegationReservation('parent', clientRequestId).delegationId
  }

  it('erases the materialized external run body when session.delegation.complete is rejected after it was written', async () => {
    const delegationId = await acceptLong('rejected-run-body')
    const { childSessionKey } = delegationReservation('parent', 'rejected-run-body')
    const capture = captureRunBodies()
    try {
      const completed = await completeDelegation(sink, delegationId, {
        conversationStore: () => new StopParentOnPersistStore(dir), prepareTrustGate
      })
      const runBody = capture.captured[capture.captured.length - 1]
      expect(runBody).toBeDefined()
      expect(runBody!.storage).toBe('external')
      expect(completed.outcome).toBe('failed')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
      expect(sink.getDelegation(delegationId)?.failureReason).toContain('停止')
      expect(await new ConversationStore(dir).read(childSessionKey)).toBeNull()
      expect(sink.bodyStore.hasExternalBody(runBody!.sha256)).toBe(false)
    } finally {
      capture.restore()
    }
  })

  it('erases the external run body when capacity rejections exhaust the attempt budget', async () => {
    const delegationId = await acceptLong('capacity-run-body')
    const { childSessionKey } = delegationReservation('parent', 'capacity-run-body')
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete') {
        return { kind: 'rejected', reason: 'capacity_exceeded', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    const capture = captureRunBodies()
    try {
      const transient = await completeDelegation(sink, delegationId, { conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: 1 })
      expect(transient.outcome).toBe('retry')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
      const exhausted = await completeDelegation(sink, delegationId, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })
      const runBody = capture.captured[capture.captured.length - 1]!
      expect(runBody.storage).toBe('external')
      expect(exhausted.outcome).toBe('failed')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
      expect(sink.bodyStore.hasExternalBody(runBody.sha256)).toBe(false)
      expect(await new ConversationStore(dir).read(childSessionKey)).toBeNull()
    } finally {
      spy.mockRestore()
      capture.restore()
    }
  })

  it('erases the external run body when the completion receipt is a rejected duplicate', async () => {
    const delegationId = await acceptLong('duplicate-rejected-run-body')
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete') {
        return {
          kind: 'duplicate',
          receipt: {
            commandId: command.commandId,
            actor: command.actor,
            type: command.type,
            payloadSha256: command.payloadSha256,
            acceptedAt: command.at,
            status: 'rejected',
            reason: 'illegal_transition',
            result: { code: 'illegal_transition', message: '委派已失败' },
            resultSeq: null,
            principal: command.actor,
            via: null,
            actorRunId: null
          }
        } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    const capture = captureRunBodies()
    try {
      const completed = await completeDelegation(sink, delegationId, { conversationStore: () => new ConversationStore(dir), prepareTrustGate })
      const runBody = capture.captured[capture.captured.length - 1]!
      expect(runBody.storage).toBe('external')
      expect(completed.outcome).toBe('failed')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
      expect(sink.bodyStore.hasExternalBody(runBody.sha256)).toBe(false)
    } finally {
      spy.mockRestore()
      capture.restore()
    }
  })

  it('erases the external run body when the completion write throws a non-retryable error on the final attempt', async () => {
    const delegationId = await acceptLong('throwing-run-body')
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete') throw new Error('delegation complete write failed')
      return originalExecute(command, extras)
    })
    const capture = captureRunBodies()
    try {
      const completed = await completeDelegation(sink, delegationId, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })
      const runBody = capture.captured[capture.captured.length - 1]!
      expect(runBody.storage).toBe('external')
      expect(completed.outcome).toBe('failed')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed' })
      expect(sink.bodyStore.hasExternalBody(runBody.sha256)).toBe(false)
    } finally {
      spy.mockRestore()
      capture.restore()
    }
  })

  it('recreates the external run body when a thrown completion write is retried', async () => {
    const delegationId = await acceptLong('throwing-retry-run-body')
    const originalExecute = sink.execute.bind(sink)
    let throws = 1
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete' && throws > 0) {
        throws -= 1
        throw new Error('SQLITE_BUSY: database is locked')
      }
      return originalExecute(command, extras)
    })
    const capture = captureRunBodies()
    try {
      const first = await completeDelegation(sink, delegationId, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: 1
      })
      expect(first.outcome).toBe('retry')
      const second = await completeDelegation(sink, delegationId, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: 2
      })
      expect(second.outcome).toBe('done')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
      const runBody = capture.captured[capture.captured.length - 1]!
      expect(sink.bodyStore.hasExternalBody(runBody.sha256)).toBe(true)
    } finally {
      spy.mockRestore()
      capture.restore()
    }
  })

  it('keeps the external run body when the completion write outcome is unknown', async () => {
    const delegationId = await acceptLong('indeterminate-run-body')
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete' || command.type === 'session.delegation.fail') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    const capture = captureRunBodies()
    try {
      const completed = await completeDelegation(sink, delegationId, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })
      const runBody = capture.captured[capture.captured.length - 1]!
      expect(runBody.storage).toBe('external')
      expect(completed.outcome).toBe('retry')
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
      expect(sink.getDelegation(delegationId)?.failureReason).toBeNull()
      expect(sink.bodyStore.hasExternalBody(runBody.sha256)).toBe(true)
    } finally {
      spy.mockRestore()
      capture.restore()
    }
  })

  it('keeps an external run body another delegated run still references when completion fails', async () => {
    const first = await acceptSessionDelegate(
      { caller: CALLER, request: { clientRequestId: 'shared-run-body-owner', task: LONG_TASK, providerId: 'claude' } },
      { sink, now: () => 1_700_000_030_100 }
    )
    expect(first).toMatchObject({ status: 'accepted' })
    if (first.status !== 'accepted') throw new Error('expected accepted')
    const owner = delegationReservation('parent', 'shared-run-body-owner')
    expect((await completeDelegation(sink, owner.delegationId, {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate
    })).outcome).toBe('done')
    const ownerRun = sink.getRun(String(first.taskId))
    expect(ownerRun?.body?.storage).toBe('external')
    const sharedSha = ownerRun!.body!.sha256

    const loser = await acceptLong('shared-run-body-loser')
    const completed = await completeDelegation(sink, loser, {
      conversationStore: () => new StopParentOnPersistStore(dir), prepareTrustGate
    })
    expect(completed.outcome).toBe('failed')
    expect(sink.getDelegation(loser)).toMatchObject({ stage: 'failed' })
    expect(sink.bodyStore.hasExternalBody(sharedSha)).toBe(true)
  })

  it('keeps a pinned external run body when completion fails', async () => {
    const delegationId = await acceptLong('pinned-run-body')
    let pinnedSha: string | undefined
    const original = sink.bodyStore.prepareBody.bind(sink.bodyStore)
    const spy = vi.spyOn(sink.bodyStore, 'prepareBody').mockImplementation((content, external) => {
      const body = original(content, external)
      if (typeof content === 'string' && content.includes('"prompt"')) {
        pinnedSha = body.sha256
        sink.bodyStore.pin(body.sha256)
      }
      return body
    })
    try {
      const completed = await completeDelegation(sink, delegationId, {
        conversationStore: () => new StopParentOnPersistStore(dir), prepareTrustGate
      })
      expect(completed.outcome).toBe('failed')
      expect(pinnedSha).toBeDefined()
      expect(sink.bodyStore.hasExternalBody(pinnedSha!)).toBe(true)
    } finally {
      spy.mockRestore()
    }
  })
})

describe('F46: same-Provider Rotom default inherits the parent selection', () => {
  it('inherits the parent model, upstream and effort for a rotom caller session stored without a profile', async () => {
    exec('session.create', 'rotom-inherit', { sessionKey: 'rotom-inherit', provider: 'rotom', profile: null, cwd: dir })
    exec('run.submit', 'rotom-inherit-run', {
      runId: 'rotom-inherit-run-id', sessionKey: 'rotom-inherit', provider: 'rotom', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access',
      modelId: 'rotom-model-a', modelProviderId: 'upstream-a', effort: 'high'
    })
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'rotom-inherit', providerSessionKey: 'p-rotom-inherit', runId: 'rotom-inherit-run-id', hop: 0, grantId: '' },
      request: { clientRequestId: 'rotom-inherit-selection', task: '默认 Rotom Profile 应继承父选择', providerId: 'rotom' }
    }, { sink, now: () => 1_700_000_040_000 })
    expect(accepted).toMatchObject({
      status: 'accepted',
      target: {
        providerId: 'rotom', agentProfileId: 'rotom:default',
        model: { id: 'rotom-model-a', providerId: 'upstream-a' }, effort: 'high'
      }
    })
  })
})

describe('F47: rotated provider key replay keeps the original receipt sequence', () => {
  const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }

  it('returns the accepted sequence and identity for a replay under a rotated provider session key', async () => {
    const request = { clientRequestId: 'rotated-replay', task: '换键重放返回原回执', providerId: 'claude' }
    const first = await acceptSessionDelegate({ caller: CALLER, request }, { sink, now: () => 1_700_000_041_000 })
    expect(first).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (first.status !== 'accepted') throw new Error('expected accepted')
    expect(first.seq).toBeGreaterThan(0)
    const replay = await acceptSessionDelegate(
      { caller: { ...CALLER, providerSessionKey: 'p-parent-rotated' }, request },
      { sink, now: () => 1_700_000_041_100 }
    )
    expect(replay).toMatchObject({
      status: 'accepted', taskId: first.taskId, sessionKey: first.sessionKey, runId: first.runId,
      clientRequestId: 'rotated-replay', stage: 'accepted', seq: first.seq
    })
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation').get()).toMatchObject({ count: 1 })
  })
})

describe('F48: unrecorded delegation failure keeps the create effect retryable', () => {
  const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
  const OWNER = 'daemon:test'

  function claimFinalAttempt(): { effectId: string; kind: string; payload: string; delegationId: string } {
    const gate = createOutboxGate(() => sink.handle.db)
    const wake = (): void => { sink.handle.db.prepare("UPDATE orch_outbox SET available_at=NULL WHERE state='pending'").run() }
    let claimed: ReturnType<typeof claimNextEffect>['effect']
    for (let attempt = 1; attempt <= OUTBOX_MAX_ATTEMPTS; attempt += 1) {
      wake()
      claimed = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: 1_700_000_050_000, kind: 'session.delegate.create' }).effect
      if (!claimed) throw new Error('expected a claimable delegation create effect')
      if (attempt < OUTBOX_MAX_ATTEMPTS) {
        expect(gate.retry(claimed.effectId, OWNER, 1_700_000_050_000, 'effect_retry').status).toBe('retry')
      }
    }
    const effect = claimed!
    const delegationId = String((JSON.parse(effect.payload) as { delegationId: string }).delegationId)
    return { effectId: effect.effectId, kind: effect.kind, payload: effect.payload, delegationId }
  }

  function tamperDelegationBody(delegationId: string): void {
    const stored = sink.handle.db.prepare('SELECT body FROM orch_p_delegation WHERE delegation_id=?').get(delegationId) as { body: string }
    const body = JSON.parse(stored.body) as { storage: string; sha256: string; bytes: number; inline?: string }
    expect(body.storage).toBe('inline')
    sink.handle.db.prepare('UPDATE orch_p_delegation SET body=? WHERE delegation_id=?')
      .run(JSON.stringify({ ...body, inline: '被篡改的任务正文' }), delegationId)
  }

  it('keeps the outbox effect pending when the final attempt cannot record failure, then completes after recovery', async () => {
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'outbox-indeterminate', task: '写入未知不耗尽委派 effect', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_050_100 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const effect = claimFinalAttempt()
    const gate = createOutboxGate(() => sink.handle.db)
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete' || command.type === 'session.delegation.fail') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      expect(await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
        prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })).toBe('defer')
      settleEffectRow(gate, effect, 'defer', {
        leaseOwner: OWNER, hasExecutor: true, scheduleRetry: () => undefined
      })
      expect(sink.getDelegation(effect.delegationId)).toMatchObject({ stage: 'accepted' })
      expect(sink.handle.db.prepare('SELECT state FROM orch_outbox WHERE effect_id=?').get(effect.effectId)).toMatchObject({ state: 'pending' })
      expect(await new ConversationStore(dir).read(String(accepted.sessionKey))).not.toBeNull()
    } finally {
      spy.mockRestore()
    }
    sink.handle.db.prepare("UPDATE orch_outbox SET available_at=NULL WHERE state='pending'").run()
    const next = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: 1_700_000_050_300, kind: 'session.delegate.create' }).effect!
    expect(await executeDelegationCreateEffect(sink, JSON.parse(next.payload), {
      prepareTrustGate, attempts: next.attempts
    })).toBe('done')
    expect(gate.succeed(next.effectId, OWNER, 1_700_000_050_400)).toBe(true)
    expect(sink.getDelegation(effect.delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(String(accepted.sessionKey))).toMatchObject({ parentSessionKey: 'parent' })
    expect(sink.handle.db.prepare('SELECT state FROM orch_outbox WHERE effect_id=?').get(next.effectId)).toMatchObject({ state: 'done' })
  })

  it('rejects a stale final attempt rewriting the row another owner has re-claimed', async () => {
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'outbox-stale-lease', task: '迟到执行不篡改新租约', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_052_100 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const effect = claimFinalAttempt()
    const reClaimAt = 1_700_000_052_000 + OUTBOX_LEASE_MS + 10
    expect(reclaimExpiredLeases(sink.handle.db, reClaimAt)).toBe(1)
    const reClaimed = claimNextEffect({ db: sink.handle.db, owner: 'daemon:new', now: reClaimAt + 1, kind: 'session.delegate.create' }).effect!
    expect(reClaimed.effectId).toBe(effect.effectId)
    expect(reClaimed.attempts).toBe(OUTBOX_MAX_ATTEMPTS + 1)
    const gate = createOutboxGate(() => sink.handle.db)
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete' || command.type === 'session.delegation.fail') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    let outcome: string
    try {
      outcome = await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
        prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })
    } finally {
      spy.mockRestore()
    }
    const rowOf = () => sink.handle.db.prepare('SELECT state, attempts, lease_owner AS leaseOwner, available_at AS availableAt FROM orch_outbox WHERE effect_id=?').get(effect.effectId)
    expect(rowOf()).toMatchObject({ state: 'running', attempts: OUTBOX_MAX_ATTEMPTS + 1, leaseOwner: 'daemon:new', availableAt: null })
    expect(outcome).toBe('defer')
    expect(gate.defer(effect.effectId, OWNER, 'delegation_recovery_pending', reClaimAt + 2, 5_000)).toBe(false)
    expect(gate.retry(effect.effectId, OWNER, reClaimAt + 2, 'effect_retry').status).toBe('lease_lost')
    expect(rowOf()).toMatchObject({ state: 'running', attempts: OUTBOX_MAX_ATTEMPTS + 1, leaseOwner: 'daemon:new' })
  })

  it('settles the recoverable delegation state as a delayed defer without touching attempts or other effects', async () => {
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'outbox-delayed-recovery', task: '延迟恢复不忙循环', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_053_000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const other = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'outbox-other-effect', task: '其他 effect 不受影响', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_053_100 })
    expect(other).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const otherDelegationId = delegationReservation('parent', 'outbox-other-effect').delegationId
    const effect = claimFinalAttempt()
    const gate = createOutboxGate(() => sink.handle.db)
    const originalExecute = sink.execute.bind(sink)
    const fenced = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete' || command.type === 'session.delegation.fail') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    const rowOf = (effectId = effect.effectId) => sink.handle.db.prepare(
      'SELECT state, attempts, lease_owner AS leaseOwner, available_at AS availableAt FROM orch_outbox WHERE effect_id=?'
    ).get(effectId) as { state: string; attempts: number; leaseOwner: string | null; availableAt: number | null }
    try {
      expect(await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
        prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })).toBe('defer')
    } finally {
      fenced.mockRestore()
    }
    // The executor itself makes no outbox write: the row still records the real attempt while running.
    expect(rowOf()).toMatchObject({ state: 'running', attempts: OUTBOX_MAX_ATTEMPTS, leaseOwner: OWNER, availableAt: null })
    const delays: number[] = []
    const settleNow = 1_700_000_053_500
    vi.useFakeTimers()
    try {
      vi.setSystemTime(settleNow)
      settleEffectRow(gate, effect, 'defer', {
        leaseOwner: OWNER, hasExecutor: true, scheduleRetry: (delayMs) => delays.push(delayMs)
      })
    } finally {
      vi.useRealTimers()
    }
    expect(delays).toHaveLength(1)
    expect(delays[0]).toBeGreaterThan(0)
    const deferred = rowOf()
    expect(deferred).toMatchObject({ state: 'pending', leaseOwner: null, attempts: OUTBOX_MAX_ATTEMPTS - 1 })
    expect(deferred.availableAt).toBe(settleNow + delays[0]!)
    const otherEffectId = (sink.handle.db.prepare(
      "SELECT effect_id AS id FROM orch_outbox WHERE kind='session.delegate.create' AND effect_id != ?"
    ).get(effect.effectId) as { id: string }).id
    expect(otherEffectId).not.toBe(effect.effectId)
    expect(sink.handle.db.prepare('SELECT payload FROM orch_outbox WHERE effect_id=?').get(otherEffectId)).toBeDefined()
    expect(JSON.parse((sink.handle.db.prepare('SELECT payload FROM orch_outbox WHERE effect_id=?').get(otherEffectId) as { payload: string }).payload).delegationId)
      .toBe(otherDelegationId)
    expect(rowOf(otherEffectId)).toMatchObject({ state: 'pending', attempts: 0, leaseOwner: null })
    // Persistent fault: no claim before the delay, then the same attempt budget retries and defers again.
    const early = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: settleNow + delays[0]! - 1, kind: 'session.delegate.create' }).effect
    expect(early?.effectId).not.toBe(effect.effectId)
    expect(rowOf()).toMatchObject({ state: 'pending', attempts: OUTBOX_MAX_ATTEMPTS - 1 })
    const retried = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: settleNow + delays[0]!, kind: 'session.delegate.create' }).effect!
    expect(retried).toMatchObject({ effectId: effect.effectId, attempts: OUTBOX_MAX_ATTEMPTS })
    const stillFenced = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete' || command.type === 'session.delegation.fail') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      expect(await executeDelegationCreateEffect(sink, JSON.parse(retried.payload), {
        prepareTrustGate, attempts: retried.attempts
      })).toBe('defer')
    } finally {
      stillFenced.mockRestore()
    }
    const secondDelays: number[] = []
    vi.useFakeTimers()
    try {
      vi.setSystemTime(settleNow + delays[0]! + 1)
      settleEffectRow(gate, retried, 'defer', {
        leaseOwner: OWNER, hasExecutor: true, scheduleRetry: (delayMs) => secondDelays.push(delayMs)
      })
    } finally {
      vi.useRealTimers()
    }
    expect(secondDelays).toHaveLength(1)
    expect(rowOf()).toMatchObject({ state: 'pending', attempts: OUTBOX_MAX_ATTEMPTS - 1 })
    // Recovery: the next delayed attempt completes and settles done through the outbox.
    const recoveredAt = settleNow + delays[0]! + secondDelays[0]! + 1
    const recovered = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: recoveredAt, kind: 'session.delegate.create' }).effect!
    expect(await executeDelegationCreateEffect(sink, JSON.parse(recovered.payload), {
      prepareTrustGate, attempts: recovered.attempts
    })).toBe('done')
    expect(gate.succeed(recovered.effectId, OWNER, recoveredAt + 1)).toBe(true)
    expect(sink.getDelegation(effect.delegationId)).toMatchObject({ stage: 'ready' })
    expect(rowOf()).toMatchObject({ state: 'done', leaseOwner: null })
  })

  it('keeps non-delegation effects on their retry and exhaustion policy', () => {
    const db = sink.handle.db
    db.prepare(
      `INSERT INTO orch_outbox (effect_id, kind, policy, run_id, causation_seq, payload, state, attempts)
       VALUES ('other-effect', 'question.respond', 'process_bound', NULL, 9999, '{}', 'pending', ?)`
    ).run(OUTBOX_MAX_ATTEMPTS - 1)
    const claimed = claimNextEffect({ db, owner: OWNER, now: 1_700_000_054_000, kind: 'question.respond' }).effect!
    expect(claimed).toMatchObject({ effectId: 'other-effect', attempts: OUTBOX_MAX_ATTEMPTS })
    const gate = createOutboxGate(() => db)
    expect(gate.retry(claimed.effectId, OWNER, 1_700_000_054_100, 'effect_retry').status).toBe('exhausted')
    expect(db.prepare('SELECT state, last_error AS lastError FROM orch_outbox WHERE effect_id=?').get('other-effect'))
      .toMatchObject({ state: 'failed', lastError: 'effect_retry' })
  })

  it('records a terminal failure and discards the draft once the fenced store recovers', async () => {
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'outbox-recover-fail', task: '恢复后记录终态失败并清理草稿', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_051_100 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    const { delegationId, childSessionKey } = delegationReservation('parent', 'outbox-recover-fail')
    tamperDelegationBody(delegationId)
    const effect = claimFinalAttempt()
    expect(effect.delegationId).toBe(delegationId)
    const gate = createOutboxGate(() => sink.handle.db)
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete' || command.type === 'session.delegation.fail') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      expect(await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
        prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })).toBe('defer')
      settleEffectRow(gate, effect, 'defer', {
        leaseOwner: OWNER, hasExecutor: true, scheduleRetry: () => undefined
      })
      expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'accepted' })
      expect(await new ConversationStore(dir).read(childSessionKey)).not.toBeNull()
    } finally {
      spy.mockRestore()
    }
    sink.handle.db.prepare("UPDATE orch_outbox SET available_at=NULL WHERE state='pending'").run()
    const next = claimNextEffect({ db: sink.handle.db, owner: OWNER, now: 1_700_000_051_300, kind: 'session.delegate.create' }).effect!
    expect(await executeDelegationCreateEffect(sink, JSON.parse(next.payload), {
      prepareTrustGate, attempts: next.attempts
    })).toBe('failed')
    expect(gate.fail(next.effectId, OWNER, 1_700_000_051_400, 'effect_failed')).toBe(true)
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'failed', failureReason: 'delegation_task_body_corrupt' })
    expect(await new ConversationStore(dir).read(childSessionKey)).toBeNull()
    expect(sink.getSession(childSessionKey)).toBeUndefined()
    expect(sink.handle.db.prepare('SELECT state FROM orch_outbox WHERE effect_id=?').get(next.effectId)).toMatchObject({ state: 'failed' })
  })
})

describe('F49: retryable rate-limit rejection does not pin the client request id', () => {
  it('accepts the same request in a new workspace window after a rate-limited attempt', async () => {
    const at = 1_700_000_060_000
    const windowMs = 600_000
    const windowStart = Math.floor(at / windowMs) * windowMs
    const workspaceKey = workspaceKeyForCwd(dir)!
    sink.handle.db.prepare(
      `INSERT INTO orch_p_session_message_counter (kind, scope_key, window_start, count)
       VALUES ('per_workspace_per_ten_minutes', ?, ?, ?)
       ON CONFLICT(kind, scope_key, window_start) DO UPDATE SET count=excluded.count`
    ).run(workspaceKey, windowStart, SESSION_MESSAGING_LIMITS.perWorkspacePerTenMinutes)
    const caller = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
    const request = { clientRequestId: 'rate-limit-retry', task: '限流窗口后可重试', providerId: 'claude' }
    const limited = await acceptSessionDelegate({ caller, request }, { sink, now: () => at })
    expect(limited).toMatchObject({ status: 'rejected', code: 'rate_limited' })
    const accepted = await acceptSessionDelegate({ caller, request }, { sink, now: () => at + windowMs })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted', clientRequestId: 'rate-limit-retry' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    expect(accepted.seq).toBeGreaterThan(0)
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation').get()).toMatchObject({ count: 1 })
  })
})

describe('F50: automatic grant revocation does not withhold an accepted delegation', () => {
  it('completes an accepted delegation after its parent admitting grant is revoked automatically', async () => {
    exec('session.create', 'helper-auto', { sessionKey: 'helper-auto', provider: 'claude', profile: null, cwd: dir })
    exec('session.create', 'auto-parent', { sessionKey: 'auto-parent', provider: 'claude', profile: null, cwd: dir })
    exec('session_message.grant', 'p-auto', {
      grantId: 'grant:p-auto', callerSessionKey: 'auto-parent', targetSessionKey: 'helper-auto'
    })
    exec('run.submit', 'auto-parent-run', {
      runId: 'auto-parent-run-id', sessionKey: 'auto-parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access', grantId: 'grant:p-auto'
    })
    const accepted = await acceptSessionDelegate({
      caller: { sessionKey: 'auto-parent', providerSessionKey: 'p-auto-parent', runId: 'auto-parent-run-id', hop: 0, grantId: 'grant:p-auto' },
      request: { clientRequestId: 'auto-revoked', task: '自动撤销后仍完成已受理委派', providerId: 'rotom' }
    }, { sink, now: () => 1_700_000_061_000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (accepted.status !== 'accepted') throw new Error('expected accepted')
    expect(exec('session_message.revoke', 'revoke-auto-parent', { grantId: 'grant:p-auto', automatic: true }).kind).toBe('accepted')
    expect(sink.handle.db.prepare('SELECT revoked_at AS revokedAt, block_requests AS blockRequests FROM orch_p_session_message_grant WHERE grant_id=?').get('grant:p-auto'))
      .toMatchObject({ blockRequests: 0 })
    const { delegationId } = delegationReservation('auto-parent', 'auto-revoked')
    const completed = await completeDelegation(sink, delegationId, { prepareTrustGate })
    expect(completed.outcome).toBe('done')
    expect(sink.getDelegation(delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(String(accepted.sessionKey))).toMatchObject({ parentSessionKey: 'auto-parent', provider: 'rotom' })
    expect(sink.getRun(String(accepted.taskId))).toMatchObject({ origin: 'agent', parentRunId: 'auto-parent-run-id' })
  })
})

describe('delegation trust baseline lifecycle', () => {
  const caller = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }

  it('rolls back a newly captured baseline when acceptance is deterministically rejected', async () => {
    let released = 0
    const prepareTrustGate = () => () => { released += 1 }
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') {
        return { kind: 'rejected', reason: 'queue_full', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      const result = await acceptSessionDelegate({
        caller,
        request: { clientRequestId: 'reject-release', task: '拒绝后释放基线', providerId: 'claude' }
      }, { sink, now: () => 1_700_000_062_000, prepareTrustGate })
      expect(result).toMatchObject({ status: 'rejected', code: 'queue_full' })
      expect(released).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps the captured baseline when the acceptance write outcome is unknown', async () => {
    let released = 0
    const prepareTrustGate = () => () => { released += 1 }
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') {
        return { kind: 'rejected', reason: 'orchestration_write_indeterminate', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      const result = await acceptSessionDelegate({
        caller,
        request: { clientRequestId: 'indeterminate-keep', task: '结果不明保留基线', providerId: 'claude' }
      }, { sink, now: () => 1_700_000_062_100, prepareTrustGate })
      expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
      expect(released).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('releases a newly captured baseline when acceptance throws a retryable rollback error', async () => {
    let released = 0
    const prepareTrustGate = () => () => { released += 1 }
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') throw new OrchestrationStoreError('orchestration_db_locked')
      return originalExecute(command, extras)
    })
    try {
      const result = await acceptSessionDelegate({
        caller,
        request: { clientRequestId: 'rollback-release', task: '确定回滚后释放基线', providerId: 'claude' }
      }, { sink, now: () => 1_700_000_062_050, prepareTrustGate })
      expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
      expect(released).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('releases a newly captured baseline when acceptance throws a classified store error', async () => {
    let released = 0
    const prepareTrustGate = () => () => { released += 1 }
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') throw new OrchestrationStoreError('orchestration_body_corrupt')
      return originalExecute(command, extras)
    })
    try {
      const result = await acceptSessionDelegate({
        caller,
        request: { clientRequestId: 'classified-release', task: '分类回滚后释放基线', providerId: 'claude' }
      }, { sink, now: () => 1_700_000_062_060, prepareTrustGate })
      expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
      expect(released).toBe(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps the baseline when an acceptance throw does not prove rollback', async () => {
    let released = 0
    const prepareTrustGate = () => () => { released += 1 }
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') throw new Error('write acknowledgement lost after commit')
      return originalExecute(command, extras)
    })
    try {
      const result = await acceptSessionDelegate({
        caller,
        request: { clientRequestId: 'unknown-keep-baseline', task: '状态不明保留基线', providerId: 'claude' }
      }, { sink, now: () => 1_700_000_062_070, prepareTrustGate })
      expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
      expect(released).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps the baseline when acceptance throws write-indeterminate', async () => {
    let released = 0
    const prepareTrustGate = () => () => { released += 1 }
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') throw new OrchestrationStoreError('orchestration_write_indeterminate')
      return originalExecute(command, extras)
    })
    try {
      const result = await acceptSessionDelegate({
        caller,
        request: { clientRequestId: 'indeterminate-throw-keep', task: '结果不明保留基线', providerId: 'claude' }
      }, { sink, now: () => 1_700_000_062_080, prepareTrustGate })
      expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
      expect(released).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('never asks completion to capture a fresh trust baseline', async () => {
    const calls: Array<{ options?: unknown }> = []
    const prepareTrustGate = (
      _runId: string,
      _provider: string,
      _cwd: string,
      options?: { persist?: boolean; capture?: boolean; wakeParent?: { provider: string; cwd: string } }
    ) => {
      calls.push({ options })
    }
    const accepted = await acceptSessionDelegate({
      caller,
      request: { clientRequestId: 'complete-no-capture', task: '完成阶段不复采信', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_062_200, prepareTrustGate })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    calls.length = 0
    const { delegationId } = delegationReservation('parent', 'complete-no-capture')
    const store = new ConversationStore(dir)
    expect((await completeDelegation(sink, delegationId, {
      conversationStore: () => store,
      prepareTrustGate
    })).outcome).toBe('done')
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) expect(call.options).toMatchObject({ persist: false, capture: false })
    calls.length = 0
    expect((await completeDelegation(sink, delegationId, {
      conversationStore: () => store,
      prepareTrustGate
    })).outcome).toBe('done')
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) expect(call.options).toMatchObject({ persist: false, capture: false })
  })

  it('returns accepted when post-commit trust baseline reuse throws', async () => {
    let calls = 0
    const accepted = await acceptSessionDelegate({
      caller,
      request: { clientRequestId: 'accept-trust-reuse-throw', task: '受理后可信复用抛错仍保持已受理', providerId: 'claude' }
    }, {
      sink,
      now: () => 1_700_000_062_300,
      prepareTrustGate: () => {
        calls += 1
        if (calls > 1) throw new Error('trust reuse unavailable')
      }
    })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(calls).toBe(2)
    expect(sink.getDelegationByClientRequest('parent', 'accept-trust-reuse-throw')).toMatchObject({ stage: 'accepted' })
  })

  it('keeps a replayed accepted delegation readable when trust baseline reuse throws', async () => {
    const request = { clientRequestId: 'replay-trust-throw', task: '重放时可信准备抛错仍返回已受理', providerId: 'claude' }
    const first = await acceptSessionDelegate({ caller, request }, { sink, now: () => 1_700_000_062_400, prepareTrustGate })
    expect(first).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const replayed = await acceptSessionDelegate({ caller, request }, {
      sink,
      now: () => 1_700_000_062_500,
      prepareTrustGate: () => { throw new Error('trust baseline unreadable') }
    })
    expect(replayed).toMatchObject({
      status: 'accepted',
      stage: 'accepted',
      taskId: (first as { taskId?: string }).taskId,
      clientRequestId: 'replay-trust-throw'
    })
  })
})

describe('pre-commit trust baseline preparation failure during delegation acceptance', () => {
  const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
  const largeTask = (label: string) => `${label}:${'L'.repeat(13_000)}`

  it('rejects structurally without leaking the raw error and erases the materialized external body', async () => {
    const task = largeTask('precommit-failure')
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const secret = 'SQLITE_IOERR /private/authorization-token'
    const calls: Array<{ runId: string; provider: string; cwd: string; options?: { persist?: boolean; wakeParent?: unknown } }> = []
    const result = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'precommit-failure', task, providerId: 'claude' }
    }, {
      sink,
      now: () => 1_700_000_064_000,
      prepareTrustGate: (runId, provider, cwd, options) => {
        calls.push({ runId, provider, cwd, ...(options ? { options } : {}) })
        throw new Error(secret)
      }
    })
    expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
    expect(result.status === 'rejected' ? result.message.trim() : '').not.toBe('')
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(JSON.stringify(result)).not.toContain('SQLITE_IOERR')
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      runId: delegationReservation('parent', 'precommit-failure').firstRunId,
      provider: 'claude',
      cwd: dir,
      options: { persist: false, wakeParent: { provider: 'claude', cwd: dir } }
    })
    expect(sink.getDelegationByClientRequest('parent', 'precommit-failure')).toBeUndefined()
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(false)
    expect(sink.handle.db.prepare("SELECT COUNT(*) AS count FROM orch_outbox WHERE kind='session.delegate.create'").get()).toMatchObject({ count: 0 })
  })

  it('keeps a same-hash body still referenced by an accepted delegation when another request fails trust setup', async () => {
    const task = largeTask('shared-reference')
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'trust-shared-owner', task, providerId: 'claude' }
    }, { sink, now: () => 1_700_000_064_100, prepareTrustGate })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)

    const failed = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'trust-shared-fail', task, providerId: 'claude' }
    }, {
      sink,
      now: () => 1_700_000_064_200,
      prepareTrustGate: () => { throw new Error('trust store blocked') }
    })
    expect(failed).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
    expect(sink.getDelegationByClientRequest('parent', 'trust-shared-owner')).toMatchObject({ stage: 'accepted' })
    expect(sink.getDelegationByClientRequest('parent', 'trust-shared-fail')).toBeUndefined()
  })

  it('cleans up a failed first attempt so the same request can retry with a fresh body', async () => {
    const task = largeTask('precommit-retry')
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const request = { clientRequestId: 'precommit-retry', task, providerId: 'claude' }
    const failed = await acceptSessionDelegate({ caller: CALLER, request }, {
      sink,
      now: () => 1_700_000_064_300,
      prepareTrustGate: () => { throw new Error('trust baseline lookup failed') }
    })
    expect(failed).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(false)

    const retried = await acceptSessionDelegate({ caller: CALLER, request }, {
      sink,
      now: () => 1_700_000_064_400,
      prepareTrustGate
    })
    expect(retried).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation').get()).toMatchObject({ count: 1 })
  })

  it('keeps the winner body and baseline when a concurrent duplicate fails pre-commit trust setup', async () => {
    const task = largeTask('concurrent-trust')
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const pending: Array<() => void> = []
    const resolveTarget = (): Promise<SessionDelegateTargetResolution> => new Promise((resolve) => {
      pending.push(() => resolve({
        ok: true,
        target: {
          providerId: 'claude', agentProfileId: null, runtimeProvider: null,
          permissionMode: 'full_access', cwd: dir, workspaceKey: workspaceKeyForCwd(dir)
        }
      }))
    })
    let trustCalls = 0
    let released = 0
    const prepareTrustGate = () => {
      trustCalls += 1
      if (trustCalls === 1) return () => { released += 1 }
      throw new Error('trust baseline unavailable')
    }
    const request = { clientRequestId: 'concurrent-trust', task, providerId: 'claude' }
    const first = acceptSessionDelegate({ caller: CALLER, request }, {
      sink, now: () => 1_700_000_064_500, resolveTarget, prepareTrustGate
    })
    const second = acceptSessionDelegate({ caller: CALLER, request }, {
      sink, now: () => 1_700_000_064_600, resolveTarget, prepareTrustGate
    })
    expect(pending).toHaveLength(2)
    pending[0]!()
    const accepted = await first
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
    pending[1]!()
    const duplicate = await second
    expect(duplicate).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
    expect(released).toBe(0)
    expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation').get()).toMatchObject({ count: 1 })
  })

  it('releases a freshly captured baseline and erases the body when acceptance is rejected for capacity', async () => {
    const task = largeTask('capacity-release')
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    let released = 0
    const prepareTrustGate = () => () => { released += 1 }
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') {
        return { kind: 'rejected', reason: 'queue_full', sticky: false, writeReceipt: false } as ReturnType<EventSink['execute']>
      }
      return originalExecute(command, extras)
    })
    try {
      const result = await acceptSessionDelegate({
        caller: CALLER,
        request: { clientRequestId: 'capacity-release', task, providerId: 'claude' }
      }, { sink, now: () => 1_700_000_064_700, prepareTrustGate })
      expect(result).toMatchObject({ status: 'rejected', code: 'queue_full' })
      expect(released).toBe(1)
      expect(sink.bodyStore.hasExternalBody(sha)).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps the body and baseline when the acceptance write outcome is unknown', async () => {
    const task = largeTask('unknown-outcome')
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    let released = 0
    const prepareTrustGate = () => () => { released += 1 }
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegate') throw new Error('write acknowledgement lost after commit')
      return originalExecute(command, extras)
    })
    try {
      const result = await acceptSessionDelegate({
        caller: CALLER,
        request: { clientRequestId: 'unknown-outcome', task, providerId: 'claude' }
      }, { sink, now: () => 1_700_000_064_800, prepareTrustGate })
      expect(result).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
      expect(released).toBe(0)
      expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
      expect(sink.getDelegationByClientRequest('parent', 'unknown-outcome')).toBeUndefined()
    } finally {
      spy.mockRestore()
    }
  })

  it('returns accepted and keeps the body and baseline when post-commit trust reuse throws', async () => {
    const task = largeTask('post-commit-trust')
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    let calls = 0
    let released = 0
    const result = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'post-commit-trust', task, providerId: 'claude' }
    }, {
      sink,
      now: () => 1_700_000_064_900,
      prepareTrustGate: () => {
        calls += 1
        if (calls === 1) return () => { released += 1 }
        throw new Error('post-commit trust reuse unavailable')
      }
    })
    expect(result).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(calls).toBe(2)
    expect(released).toBe(0)
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
    expect(sink.getDelegationByClientRequest('parent', 'post-commit-trust')).toMatchObject({ stage: 'accepted' })
  })

  it('erases the new generation body when pre-commit trust setup fails after an old generation was deleted', async () => {
    const task = largeTask('old-generation')
    const sha = sha256Hex(Buffer.from(task, 'utf8'))
    const ROTATED = { ...CALLER, providerSessionKey: 'p-parent-rotated' }
    const request = { clientRequestId: 'old-generation', task, providerId: 'claude' }
    const first = await acceptSessionDelegate({ caller: CALLER, request }, {
      sink, now: () => 1_700_000_065_000, prepareTrustGate
    })
    expect(first).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
    const reserved = delegationReservation('parent', 'old-generation')

    expect(sink.execute({
      type: 'session.delete',
      commandId: 'delete-parent-for-old-generation',
      actor: 'user:local',
      scope: 'local',
      at: 1_700_000_065_100,
      payload: { sessionKey: 'parent', cwd: dir },
      payloadSha256: sha256Hex(canonicalJson({ sessionKey: 'parent', cwd: dir }))
    } as never).kind).toBe('accepted')
    expect(sink.getDelegation(reserved.delegationId)).toBeUndefined()
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(false)

    exec('session.create', 'parent-reaccept-old-generation', {
      sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir, title: 'Parent again'
    })
    exec('run.submit', 'parent-run-reaccept-old-generation', {
      runId: 'parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })

    const failed = await acceptSessionDelegate({ caller: ROTATED, request }, {
      sink, now: () => 1_700_000_065_200,
      prepareTrustGate: () => { throw new Error('trust baseline lookup failed') }
    })
    expect(failed).toMatchObject({ status: 'rejected', code: 'orchestration_unavailable' })
    expect(sink.getDelegation(reserved.delegationId)).toBeUndefined()
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(false)

    const retried = await acceptSessionDelegate({ caller: ROTATED, request }, {
      sink, now: () => 1_700_000_065_300, prepareTrustGate
    })
    expect(retried).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(sink.bodyStore.hasExternalBody(sha)).toBe(true)
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'accepted' })
  })
})

describe('F26/F28: final delegation attempt retry classification and duplicate rejections', () => {
  const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }

  async function acceptCorruptBody(clientRequestId: string) {
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId, task: '损坏正文触发确定性失败', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_090_000 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', clientRequestId)
    const stored = sink.handle.db.prepare('SELECT body FROM orch_p_delegation WHERE delegation_id=?')
      .get(reserved.delegationId) as { body: string }
    const body = JSON.parse(stored.body) as { inline?: string }
    expect(body.inline).toBeTypeOf('string')
    sink.handle.db.prepare('UPDATE orch_p_delegation SET body=? WHERE delegation_id=?')
      .run(JSON.stringify({ ...body, inline: '被篡改的任务正文' }), reserved.delegationId)
    return reserved
  }

  function duplicateRejected(
    command: { commandId: string; actor: string; type: string; payloadSha256: string; at: number },
    reason: string
  ) {
    return {
      kind: 'duplicate',
      receipt: {
        commandId: command.commandId,
        actor: command.actor,
        type: command.type,
        payloadSha256: command.payloadSha256,
        acceptedAt: command.at,
        status: 'rejected',
        reason,
        result: { code: reason, message: '并发结算已拒绝' },
        resultSeq: null,
        principal: command.actor,
        via: null,
        actorRunId: null
      }
    } as ReturnType<EventSink['execute']>
  }

  it('steps past a rejected duplicate fail receipt on the final attempt and converges to failed', async () => {
    const reserved = await acceptCorruptBody('duplicate-fail-fresh')
    const base = `session-delegation-fail:${reserved.delegationId}`
    const originalExecute = sink.execute.bind(sink)
    let duplicateCalls = 0
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.fail' && command.commandId === base) {
        duplicateCalls += 1
        sink.handle.db.prepare(
          `INSERT INTO orch_command
             (command_id, actor, type, payload_sha256, accepted_at, status, reason, result, result_seq, principal, via, actor_run_id)
           VALUES (?, ?, ?, ?, ?, 'rejected', ?, ?, NULL, ?, NULL, NULL)`
        ).run(
          command.commandId,
          command.actor,
          command.type,
          command.payloadSha256,
          command.at,
          'illegal_transition',
          JSON.stringify({ code: 'illegal_transition', message: '并发结算已拒绝' }),
          command.actor
        )
        return duplicateRejected(command, 'illegal_transition')
      }
      return originalExecute(command, extras)
    })
    try {
      expect(await executeDelegationCreateEffect(sink, { delegationId: reserved.delegationId }, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })).toBe('failed')
    } finally {
      spy.mockRestore()
    }
    expect(duplicateCalls).toBe(1)
    expect(sink.getReceipt(`${base}:1`, 'system')?.status).toBe('accepted')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'failed' })
    expect(await new ConversationStore(dir).read(reserved.childSessionKey)).toBeNull()
  })

  it('defers a rejected duplicate fail receipt with a retryable reason instead of stranding the delegation', async () => {
    const reserved = await acceptCorruptBody('duplicate-fail-retryable')
    const base = `session-delegation-fail:${reserved.delegationId}`
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.fail' && command.commandId === base) {
        return duplicateRejected(command, 'orchestration_write_indeterminate')
      }
      return originalExecute(command, extras)
    })
    try {
      expect(await executeDelegationCreateEffect(sink, { delegationId: reserved.delegationId }, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })).toBe('defer')
    } finally {
      spy.mockRestore()
    }
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'accepted' })
    expect(await new ConversationStore(dir).read(reserved.childSessionKey)).not.toBeNull()
  })

  it('defers a retryable thrown store error on the final completion attempt and converges after recovery', async () => {
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'locked-complete-final', task: '存储锁竞争最终尝试延迟恢复', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_090_100 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', 'locked-complete-final')
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete') throw new OrchestrationStoreError('orchestration_db_locked')
      return originalExecute(command, extras)
    })
    try {
      expect(await executeDelegationCreateEffect(sink, { delegationId: reserved.delegationId }, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })).toBe('defer')
    } finally {
      spy.mockRestore()
    }
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'accepted' })
    expect(await new ConversationStore(dir).read(reserved.childSessionKey)).not.toBeNull()
    expect(await executeDelegationCreateEffect(sink, { delegationId: reserved.delegationId }, {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
    })).toBe('done')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(reserved.childSessionKey)).toBeDefined()
  })

  it('keeps a rejected duplicate completion with a retryable reason retryable before the budget is spent', async () => {
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'duplicate-complete-retryable', task: '完成重复拒绝容量原因仍可重试', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_090_200 })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', 'duplicate-complete-retryable')
    const originalExecute = sink.execute.bind(sink)
    let duplicateCalls = 0
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.complete') {
        duplicateCalls += 1
        return duplicateRejected(command, 'capacity_exceeded')
      }
      return originalExecute(command, extras)
    })
    try {
      const transient = await completeDelegation(sink, reserved.delegationId, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: 1
      })
      expect(transient).toMatchObject({ outcome: 'retry', retryCause: 'store_unavailable' })
      expect(duplicateCalls).toBe(1)
      expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'accepted' })
      expect(await new ConversationStore(dir).read(reserved.childSessionKey)).not.toBeNull()
    } finally {
      spy.mockRestore()
    }
  })
})

describe('F7/F26: stale system receipts from a deleted delegation generation', () => {
  const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
  const ROTATED = { ...CALLER, providerSessionKey: 'p-parent-rotated' }
  const OWNER = 'daemon:stale-system-receipt'

  async function runCreation(at: number): Promise<string> {
    const gate = createOutboxGate(() => sink.handle.db)
    const claimed = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: at, kind: 'session.delegate.create'
    }).effect
    expect(claimed).toBeDefined()
    const outcome = await executeDelegationCreateEffect(sink, JSON.parse(claimed!.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: claimed!.attempts
    })
    if (outcome === 'done') expect(gate.succeed(claimed!.effectId, OWNER, at + 1)).toBe(true)
    else expect(gate.fail(claimed!.effectId, OWNER, at + 1, 'stale_receipt_test')).toBe(true)
    return outcome
  }

  function tamperBody(delegationId: string): void {
    const stored = sink.handle.db.prepare('SELECT body FROM orch_p_delegation WHERE delegation_id=?')
      .get(delegationId) as { body: string }
    const body = JSON.parse(stored.body) as { inline?: string }
    expect(body.inline).toBeTypeOf('string')
    sink.handle.db.prepare('UPDATE orch_p_delegation SET body=? WHERE delegation_id=?')
      .run(JSON.stringify({ ...body, inline: '被篡改的任务正文' }), delegationId)
  }

  it('creates a fresh child run after deleting a completed instance and re-accepting the same reservation', async () => {
    const first = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'stale-complete-reaccept', task: 'TASK-stale-complete-reaccept', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_091_000, prepareTrustGate })
    expect(first).toMatchObject({ status: 'accepted', stage: 'accepted' })
    if (first.status !== 'accepted') throw new Error('expected accepted')
    const reserved = delegationReservation('parent', 'stale-complete-reaccept')
    expect(await runCreation(1_700_000_091_100)).toBe('done')
    expect(sink.getDelegation(reserved.delegationId)?.stage).toBe('ready')
    expect(sink.getSession(reserved.childSessionKey)).toBeDefined()
    expect(sink.getRun(reserved.firstRunId)).toBeDefined()
    const completeReceipt = `session-delegation-complete:${reserved.delegationId}`
    expect(sink.getReceipt(completeReceipt, 'system')?.status).toBe('accepted')

    expect(sink.deleteSession({
      sessionKey: reserved.childSessionKey, cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_091_200
    }).status).toBe('deleted')
    expect(sink.getDelegation(reserved.delegationId)).toBeUndefined()
    expect(sink.getRun(reserved.firstRunId)).toBeUndefined()
    expect(sink.getReceipt(completeReceipt, 'system')?.status).toBe('accepted')

    sink.close()
    sink = EventSink.open({ userDataDir: dir })
    expect(sink.getReceipt(completeReceipt, 'system')?.status).toBe('accepted')

    const second = await acceptSessionDelegate({
      caller: ROTATED,
      request: { clientRequestId: 'stale-complete-reaccept', task: 'TASK-stale-complete-reaccept', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_091_300, prepareTrustGate })
    expect(second).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(await runCreation(1_700_000_091_400)).toBe('done')
    expect(sink.getDelegation(reserved.delegationId)?.stage).toBe('ready')
    expect(sink.getSession(reserved.childSessionKey)).toBeDefined()
    expect(sink.getRun(reserved.firstRunId)).toBeDefined()
  })

  it('records a fresh failure after deleting a failed instance and re-accepting the same reservation', async () => {
    const first = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'stale-fail-reaccept', task: 'TASK-stale-fail-reaccept', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_092_000, prepareTrustGate })
    expect(first).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', 'stale-fail-reaccept')
    tamperBody(reserved.delegationId)
    expect(await runCreation(1_700_000_092_100)).toBe('failed')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'failed' })
    const failReceipt = `session-delegation-fail:${reserved.delegationId}`
    expect(sink.getReceipt(failReceipt, 'system')?.status).toBe('accepted')

    expect(sink.execute({
      type: 'session.delete',
      commandId: 'delete-parent-for-stale-fail',
      actor: 'user:local',
      scope: 'local',
      at: 1_700_000_092_200,
      payload: { sessionKey: 'parent', cwd: dir },
      payloadSha256: sha256Hex(canonicalJson({ sessionKey: 'parent', cwd: dir }))
    } as never).kind).toBe('accepted')
    expect(sink.getDelegation(reserved.delegationId)).toBeUndefined()
    expect(sink.getReceipt(failReceipt, 'system')?.status).toBe('accepted')

    exec('session.create', 'parent-reaccept', { sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir, title: 'Parent again' })
    exec('run.submit', 'parent-run-reaccept', {
      runId: 'parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const second = await acceptSessionDelegate({
      caller: ROTATED,
      request: { clientRequestId: 'stale-fail-reaccept', task: 'TASK-stale-fail-reaccept', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_092_300, prepareTrustGate })
    expect(second).toMatchObject({ status: 'accepted', stage: 'accepted' })
    tamperBody(reserved.delegationId)
    expect(await runCreation(1_700_000_092_400)).toBe('failed')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'failed' })
  })

  it('does not reuse an accepted cancel receipt after deleting and re-accepting the same delegation with a rotated providerSessionKey', async () => {
    const clientRequestId = 'stale-cancel-reaccept'
    const first = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId, task: 'TASK-stale-cancel-reaccept', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_097_000, prepareTrustGate })
    expect(first).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', clientRequestId)
    expect(await runCreation(1_700_000_097_100)).toBe('done')
    expect(sink.getRun(reserved.firstRunId)?.stopState ?? null).toBeNull()

    const oldCancel = interruptDelegationTask(sink, {
      caller: ROTATED, taskId: reserved.firstRunId, requestRunStop: () => true, now: 1_700_000_097_200
    })
    expect(oldCancel.ok).toBe(true)
    if (!oldCancel.ok) throw new Error(oldCancel.message)
    expect(oldCancel.outcome.status).toBe('interrupt_requested')
    expect(sink.getRun(reserved.firstRunId)?.stopState).toBe('requested')
    const staleReceipt = `delegation-task-cancel:${reserved.firstRunId}`
    expect(sink.getReceipt(staleReceipt, 'agent:p-parent-rotated')?.status).toBe('accepted')

    expect(sink.deleteSession({
      sessionKey: reserved.childSessionKey, cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_097_300
    }).status).toBe('deleted')
    expect(sink.getRun(reserved.firstRunId)).toBeUndefined()
    expect(sink.getDelegation(reserved.delegationId)).toBeUndefined()
    expect(sink.getReceipt(staleReceipt, 'agent:p-parent-rotated')?.status).toBe('accepted')

    const second = await acceptSessionDelegate({
      caller: ROTATED,
      request: { clientRequestId, task: 'TASK-stale-cancel-reaccept', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_097_400, prepareTrustGate })
    expect(second).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(await runCreation(1_700_000_097_500)).toBe('done')
    expect(sink.getRun(reserved.firstRunId)?.stopState ?? null).toBeNull()
    const before = sink.listEvents().filter((event) =>
      event.runId === reserved.firstRunId && event.type === 'run.stop_requested').length

    const fresh = interruptDelegationTask(sink, {
      caller: ROTATED, taskId: reserved.firstRunId, requestRunStop: () => true, now: 1_700_000_097_600
    })
    expect(fresh.ok).toBe(true)
    if (!fresh.ok) throw new Error(fresh.message)
    expect(fresh.outcome.status).toBe('interrupt_requested')
    expect(sink.getRun(reserved.firstRunId)?.stopState).toBe('requested')
    const after = sink.listEvents().filter((event) =>
      event.runId === reserved.firstRunId && event.type === 'run.stop_requested').length
    expect(after).toBe(before + 1)

    const retry = interruptDelegationTask(sink, {
      caller: ROTATED, taskId: reserved.firstRunId, requestRunStop: () => true, now: 1_700_000_097_700
    })
    expect(retry.ok).toBe(true)
    expect(sink.listEvents().filter((event) =>
      event.runId === reserved.firstRunId && event.type === 'run.stop_requested')).toHaveLength(after)
  })

  function duplicateRejected(
    command: { commandId: string; actor: string; type: string; payloadSha256: string; at: number },
    reason: string
  ) {
    return {
      kind: 'duplicate',
      receipt: {
        commandId: command.commandId,
        actor: command.actor,
        type: command.type,
        payloadSha256: command.payloadSha256,
        acceptedAt: command.at,
        status: 'rejected',
        reason,
        result: { code: reason, message: '并发结算已拒绝' },
        resultSeq: null,
        principal: command.actor,
        via: null,
        actorRunId: null
      }
    } as ReturnType<EventSink['execute']>
  }

  function recordRejectedReceipt(command: { commandId: string; actor: string; type: string; payloadSha256: string; at: number }): void {
    sink.handle.db.prepare(
      `INSERT OR REPLACE INTO orch_command
         (command_id, actor, type, payload_sha256, accepted_at, status, reason, result, result_seq, principal, via, actor_run_id)
       VALUES (?, ?, ?, ?, ?, 'rejected', ?, ?, NULL, ?, NULL, NULL)`
    ).run(
      command.commandId,
      command.actor,
      command.type,
      command.payloadSha256,
      command.at,
      'illegal_transition',
      JSON.stringify({ code: 'illegal_transition', message: '并发结算已拒绝' }),
      command.actor
    )
  }

  it('steps past several consecutive rejected fail receipts and records the failure', async () => {
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'multi-duplicate-fail', task: 'TASK-multi-duplicate-fail', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_093_000, prepareTrustGate })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', 'multi-duplicate-fail')
    tamperBody(reserved.delegationId)
    const base = `session-delegation-fail:${reserved.delegationId}`
    const originalExecute = sink.execute.bind(sink)
    const rejectedIds: string[] = []
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.fail' && rejectedIds.length < 3) {
        rejectedIds.push(command.commandId)
        recordRejectedReceipt(command)
        return duplicateRejected(command, 'illegal_transition')
      }
      return originalExecute(command, extras)
    })
    try {
      expect(await executeDelegationCreateEffect(sink, { delegationId: reserved.delegationId }, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })).toBe('failed')
    } finally {
      spy.mockRestore()
    }
    expect(rejectedIds).toEqual([base, `${base}:1`, `${base}:2`])
    expect(sink.getReceipt(`${base}:3`, 'system')?.status).toBe('accepted')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'failed' })
  })

  it('defers bounded repeated fail rejections without stranding the effect, then recovers', async () => {
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'bounded-duplicate-fail', task: 'TASK-bounded-duplicate-fail', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_094_000, prepareTrustGate })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', 'bounded-duplicate-fail')
    tamperBody(reserved.delegationId)
    const effect = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: 1_700_000_094_100, kind: 'session.delegate.create'
    }).effect!
    expect(effect).toBeDefined()
    const originalExecute = sink.execute.bind(sink)
    let failCalls = 0
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.fail') {
        failCalls += 1
        recordRejectedReceipt(command)
        return duplicateRejected(command, 'illegal_transition')
      }
      return originalExecute(command, extras)
    })
    try {
      expect(await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })).toBe('defer')
    } finally {
      spy.mockRestore()
    }
    // Bounded stepping prevents an unbounded hot loop while the accepted task stays runnable.
    expect(failCalls).toBe(4)
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'accepted' })
    const gate = createOutboxGate(() => sink.handle.db)
    expect(gate.defer(effect.effectId, OWNER, 'effect_recoverable', 1_700_000_094_200, 5_000)).toBe(true)
    expect(sink.handle.db.prepare('SELECT state, available_at AS availableAt FROM orch_outbox WHERE effect_id=?')
      .get(effect.effectId)).toMatchObject({ state: 'pending', availableAt: 1_700_000_099_200 })

    sink.handle.db.prepare("UPDATE orch_outbox SET available_at=NULL WHERE state='pending'").run()
    const next = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: 1_700_000_100_000, kind: 'session.delegate.create'
    }).effect!
    expect(await executeDelegationCreateEffect(sink, JSON.parse(next.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: next.attempts
    })).toBe('failed')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'failed' })
  })

  it('defers a thrown fail-command store error on the final attempt and recovers', async () => {
    const accepted = await acceptSessionDelegate({
      caller: CALLER,
      request: { clientRequestId: 'final-fail-store-error', task: 'TASK-final-fail-store-error', providerId: 'claude' }
    }, { sink, now: () => 1_700_000_095_000, prepareTrustGate })
    expect(accepted).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', 'final-fail-store-error')
    tamperBody(reserved.delegationId)
    const originalExecute = sink.execute.bind(sink)
    const spy = vi.spyOn(sink, 'execute').mockImplementation((command, extras) => {
      if (command.type === 'session.delegation.fail') throw new OrchestrationStoreError('orchestration_db_locked')
      return originalExecute(command, extras)
    })
    try {
      expect(await executeDelegationCreateEffect(sink, { delegationId: reserved.delegationId }, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
      })).toBe('defer')
    } finally {
      spy.mockRestore()
    }
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'accepted' })
    expect(await executeDelegationCreateEffect(sink, { delegationId: reserved.delegationId }, {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
    })).toBe('failed')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'failed' })
  })
})

describe('F27: fallback target resolution follows the active run provider', () => {
  it('infers the target provider and profile from the active run after a queued run overwrote the session projection', async () => {
    exec('session.create', 'active-provider-session', {
      sessionKey: 'active-provider-session', provider: 'rotom', profile: 'rotom:default', cwd: dir
    })
    exec('run.submit', 'active-provider-run', {
      runId: 'active-provider-run-id', sessionKey: 'active-provider-session', provider: 'rotom', profile: 'rotom:default', cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    exec('run.submit', 'active-provider-queued', {
      runId: 'active-provider-queued-id', sessionKey: 'active-provider-session', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'queued', permissionMode: 'default'
    })
    expect(sink.getSession('active-provider-session')?.provider).toBe('claude')
    expect(sink.getSession('active-provider-session')?.activeRunId).toBe('active-provider-run-id')
    const result = resolveDelegateTargetFallback({
      sink,
      caller: { sessionKey: 'active-provider-session', providerSessionKey: 'p-active', runId: 'active-provider-run-id', hop: 0, grantId: '' },
      callerRun: sink.getRun('active-provider-run-id')!,
      callerSession: sink.getSession('active-provider-session')!,
      request: { clientRequestId: 'active-provider-delegate', task: 'active run provider' }
    })
    expect(result).toMatchObject({ ok: true, target: { providerId: 'rotom', agentProfileId: 'rotom:default' } })
  })
})

describe('F28: a stale create executor cannot touch a re-accepted generation', () => {
  const CALLER = { sessionKey: 'parent', providerSessionKey: 'p-parent', runId: 'parent-run-id', hop: 0, grantId: '' }
  const ROTATED = { ...CALLER, providerSessionKey: 'p-parent-rotated' }
  const OWNER = 'daemon:f28-stale-generation'
  const largeTask = (label: string) => `${label}:${'T'.repeat(13_000)}`

  async function runInFlight(options: { existingNewDraft: boolean }) {
    const oldRequest = { clientRequestId: 'f28-reaccept', task: largeTask('OLD-GENERATION'), title: '旧一代', providerId: 'claude' }
    const newRequest = { clientRequestId: 'f28-reaccept', task: largeTask('NEW-GENERATION'), title: '新一代', providerId: 'claude' }
    const newBodySha = sha256Hex(Buffer.from(newRequest.task, 'utf8'))
    const acceptedOld = await acceptSessionDelegate({ caller: CALLER, request: oldRequest }, {
      sink, now: () => 1_700_000_098_000, prepareTrustGate
    })
    expect(acceptedOld).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', oldRequest.clientRequestId)
    const effect = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: 1_700_000_098_100, kind: 'session.delegate.create'
    }).effect!
    expect(effect).toBeDefined()

    let releaseRead!: () => void
    let readStarted!: () => void
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve })
    const started = new Promise<void>((resolve) => { readStarted = resolve })
    let blocked = false
    class BlockingStore extends ConversationStore {
      override async read(id: string) {
        if (id === reserved.childSessionKey && !blocked) {
          blocked = true
          readStarted()
          await readGate
        }
        return super.read(id)
      }
    }
    const store = new BlockingStore(dir)
    const oldCompletion = completeDelegation(sink, reserved.delegationId, {
      conversationStore: () => store, prepareTrustGate, attempts: 0
    })
    await started
    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_098_200 }).status)
      .toBe('deleted')
    expect(sink.getDelegation(reserved.delegationId)).toBeUndefined()
    expect(sink.handle.db.prepare('SELECT state FROM orch_outbox WHERE effect_id=?').get(effect.effectId)).toMatchObject({ state: 'running' })

    exec('session.create', 'parent-reaccept-f28', { sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir, title: 'Parent again' })
    exec('run.submit', 'parent-run-reaccept-f28', {
      runId: 'parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const acceptedNew = await acceptSessionDelegate({ caller: ROTATED, request: newRequest }, {
      sink, now: () => 1_700_000_098_300, prepareTrustGate
    })
    expect(acceptedNew).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(sink.bodyStore.hasExternalBody(newBodySha)).toBe(true)
    const nextEffect = sink.listOutbox().find((row) => row.kind === 'session.delegate.create' && row.effectId !== effect.effectId)
    expect(nextEffect?.effectId).toBeDefined()

    if (options.existingNewDraft) {
      expect(await completeDelegation(sink, reserved.delegationId, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate
      })).toMatchObject({ outcome: 'done' })
      expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'ready' })
    }
    releaseRead()
    expect((await oldCompletion).outcome).toBe('failed')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: options.existingNewDraft ? 'ready' : 'accepted' })
    if (!options.existingNewDraft) {
      expect(await completeDelegation(sink, reserved.delegationId, {
        conversationStore: () => new ConversationStore(dir), prepareTrustGate
      })).toMatchObject({ outcome: 'done' })
    }
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(reserved.childSessionKey)).toBeDefined()
    expect(sink.getRun(reserved.firstRunId)).toBeDefined()
    expect(sink.bodyStore.hasExternalBody(newBodySha)).toBe(true)
    const draft = await new ConversationStore(dir).read(reserved.childSessionKey)
    expect(draft?.delegation?.taskId).toBe(reserved.firstRunId)
    expect(draft?.delegation?.intentHash).toBe(delegationIntentDigest({ ...newRequest, title: '新一代' }))
    const completeReceiptsBefore = sink.handle.db.prepare(
      "SELECT COUNT(*) AS count FROM orch_command WHERE command_id LIKE 'session-delegation-complete:%' AND status='accepted'"
    ).get() as { count: number }
    expect(await executeDelegationCreateEffect(sink, JSON.parse(effect.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: OUTBOX_MAX_ATTEMPTS
    })).toBe('failed')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'ready' })
    expect((await new ConversationStore(dir).read(reserved.childSessionKey))?.delegation?.intentHash)
      .toBe(delegationIntentDigest({ ...newRequest, title: '新一代' }))
    expect(sink.bodyStore.hasExternalBody(newBodySha)).toBe(true)
    expect(sink.handle.db.prepare(
      "SELECT COUNT(*) AS count FROM orch_command WHERE command_id LIKE 'session-delegation-complete:%' AND status='accepted'"
    ).get()).toMatchObject({ count: completeReceiptsBefore.count })
    expect(sink.handle.db.prepare('SELECT state FROM orch_outbox WHERE effect_id=?').get(effect.effectId)).toMatchObject({ state: 'running' })
  }

  it('does not complete, fail, or discard the new generation when an old create draft lands after deletion and re-acceptance', async () => {
    await runInFlight({ existingNewDraft: false })
  })

  it('leaves a completed new generation draft and baseline untouched when the old create conflicts', async () => {
    await runInFlight({ existingNewDraft: true })
  })

  it('does not let a claimed old create effect consume a re-accepted generation with identical payload', async () => {
    const request = {
      clientRequestId: 'f28-claimed-reaccept',
      task: largeTask('SAME-GENERATION-PAYLOAD'),
      title: '同一委派',
      providerId: 'claude'
    }
    const acceptedOld = await acceptSessionDelegate({ caller: CALLER, request }, {
      sink, now: () => 1_700_000_099_000, prepareTrustGate
    })
    expect(acceptedOld).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', request.clientRequestId)
    const oldEffect = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: 1_700_000_099_100, kind: 'session.delegate.create'
    }).effect!
    expect(oldEffect).toBeDefined()

    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_099_200 }).status)
      .toBe('deleted')
    expect(sink.handle.db.prepare('SELECT state FROM orch_outbox WHERE effect_id=?').get(oldEffect.effectId))
      .toMatchObject({ state: 'running' })

    exec('session.create', 'parent-reaccept-claimed-f28', { sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir, title: 'Parent again' })
    exec('run.submit', 'parent-run-reaccept-claimed-f28', {
      runId: 'parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const acceptedNew = await acceptSessionDelegate({ caller: ROTATED, request }, {
      sink, now: () => 1_700_000_099_300, prepareTrustGate
    })
    expect(acceptedNew).toMatchObject({ status: 'accepted', stage: 'accepted' })

    expect(await executeDelegationCreateEffect(sink, JSON.parse(oldEffect.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: oldEffect.attempts,
      expectedAcceptanceSeq: oldEffect.causationSeq
    })).toBe('failed')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'accepted', callerActor: 'agent:p-parent-rotated' })
    expect(await new ConversationStore(dir).read(reserved.childSessionKey)).toBeNull()

    const newEffect = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: 1_700_000_099_400, kind: 'session.delegate.create'
    }).effect!
    expect(newEffect.causationSeq).not.toBe(oldEffect.causationSeq)
    expect(await executeDelegationCreateEffect(sink, JSON.parse(newEffect.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: newEffect.attempts,
      expectedAcceptanceSeq: newEffect.causationSeq
    })).toBe('done')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'ready' })
  })

  it('does not let a stale generation cleanup delete a same-intent re-accepted draft during async discard', async () => {
    const request = {
      clientRequestId: 'f28-same-intent-reaccept',
      task: 'SAME-INTENT-TASK',
      title: '同一意图委派',
      providerId: 'claude'
    }
    const acceptedOld = await acceptSessionDelegate({ caller: CALLER, request }, {
      sink, now: () => 1_700_000_100_000, prepareTrustGate
    })
    expect(acceptedOld).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', request.clientRequestId)

    let releasePersist!: () => void
    let persistStarted!: () => void
    const persistGate = new Promise<void>((resolve) => { releasePersist = resolve })
    const persisted = new Promise<void>((resolve) => { persistStarted = resolve })
    let blockDiscardRead = false
    let releaseDiscardRead!: () => void
    let discardReadStarted!: () => void
    const discardGate = new Promise<void>((resolve) => { releaseDiscardRead = resolve })
    const discardStarted = new Promise<void>((resolve) => { discardReadStarted = resolve })
    class AckLostStore extends ConversationStore {
      override async persist(conversation: Parameters<ConversationStore['persist']>[0], exclusive = false) {
        await super.persist(conversation, exclusive)
        persistStarted()
        await persistGate
        throw new Error('storage acknowledgement lost')
      }
      override async read(id: string) {
        if (blockDiscardRead && id === reserved.childSessionKey) {
          blockDiscardRead = false
          discardReadStarted()
          await discardGate
        }
        return super.read(id)
      }
    }
    const oldCompletion = completeDelegation(sink, reserved.delegationId, {
      conversationStore: () => new AckLostStore(dir), prepareTrustGate, attempts: 0
    })
    await persisted
    expect(await new ConversationStore(dir).read(reserved.childSessionKey)).not.toBeNull()
    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_100_100 }).status)
      .toBe('deleted')
    expect(sink.getDelegation(reserved.delegationId)).toBeUndefined()
    blockDiscardRead = true
    releasePersist()
    await discardStarted

    exec('session.create', 'parent-reaccept-same-intent-f28', { sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir, title: 'Parent again' })
    exec('run.submit', 'parent-run-reaccept-same-intent-f28', {
      runId: 'parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    const acceptedNew = await acceptSessionDelegate({ caller: ROTATED, request }, {
      sink, now: () => 1_700_000_100_200, prepareTrustGate
    })
    expect(acceptedNew).toMatchObject({ status: 'accepted', stage: 'accepted' })
    expect(await completeDelegation(sink, reserved.delegationId, {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate
    })).toMatchObject({ outcome: 'done' })
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(reserved.childSessionKey)).toBeDefined()

    releaseDiscardRead()
    expect((await oldCompletion).outcome).toBe('failed')
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(reserved.childSessionKey)).toBeDefined()
    expect(sink.getRun(reserved.firstRunId)).toBeDefined()
    const draft = await new ConversationStore(dir).read(reserved.childSessionKey)
    expect(draft?.delegation?.intentHash).toBe(delegationIntentDigest(request))
    expect(draft?.revision).toBe(0)
  })

  it('settles the claimed old effect failed without touching the same-owner re-accepted effect or child', async () => {
    const request = {
      clientRequestId: 'f28-claimed-same-owner',
      task: 'SAME-OWNER-CLAIMED-TASK',
      title: '同 owner 租约',
      providerId: 'claude'
    }
    expect(await acceptSessionDelegate({ caller: CALLER, request }, {
      sink, now: () => 1_700_000_101_000, prepareTrustGate
    })).toMatchObject({ status: 'accepted', stage: 'accepted' })
    const reserved = delegationReservation('parent', request.clientRequestId)
    const gate = createOutboxGate(() => sink.handle.db)
    const oldEffect = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: 1_700_000_101_100, kind: 'session.delegate.create'
    }).effect!
    expect(oldEffect.kind).toBe('session.delegate.create')

    expect(sink.deleteSession({ sessionKey: 'parent', cwd: dir, actor: 'system', scope: 'system', at: 1_700_000_101_200 }).status)
      .toBe('deleted')
    exec('session.create', 'parent-reaccept-same-owner-f28', { sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir, title: 'Parent again' })
    exec('run.submit', 'parent-run-reaccept-same-owner-f28', {
      runId: 'parent-run-id', sessionKey: 'parent', provider: 'claude', profile: null, cwd: dir,
      claimMode: 'immediate', dispatchImmediately: true, permissionMode: 'full_access'
    })
    expect(await acceptSessionDelegate({ caller: ROTATED, request }, {
      sink, now: () => 1_700_000_101_300, prepareTrustGate
    })).toMatchObject({ status: 'accepted', stage: 'accepted' })

    const newEffect = claimNextEffect({
      db: sink.handle.db, owner: OWNER, now: 1_700_000_101_400, kind: 'session.delegate.create'
    }).effect!
    expect(newEffect.kind).toBe('session.delegate.create')
    expect(newEffect.effectId).not.toBe(oldEffect.effectId)
    expect(await executeDelegationCreateEffect(sink, JSON.parse(newEffect.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: newEffect.attempts,
      expectedAcceptanceSeq: newEffect.causationSeq
    })).toBe('done')
    expect(gate.succeed(newEffect.effectId, OWNER, 1_700_000_101_500)).toBe(true)
    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'ready' })

    expect(await executeDelegationCreateEffect(sink, JSON.parse(oldEffect.payload), {
      conversationStore: () => new ConversationStore(dir), prepareTrustGate, attempts: oldEffect.attempts,
      expectedAcceptanceSeq: oldEffect.causationSeq
    })).toBe('failed')
    expect(gate.fail(oldEffect.effectId, OWNER, 1_700_000_101_600, 'effect_failed')).toBe(true)

    expect(sink.getDelegation(reserved.delegationId)).toMatchObject({ stage: 'ready' })
    expect(sink.getSession(reserved.childSessionKey)).toBeDefined()
    expect(sink.getRun(reserved.firstRunId)).toBeDefined()
    expect(await new ConversationStore(dir).read(reserved.childSessionKey)).not.toBeNull()
    expect(sink.handle.db.prepare('SELECT state FROM orch_outbox WHERE effect_id=?').get(newEffect.effectId)).toMatchObject({ state: 'done' })
    expect(sink.handle.db.prepare('SELECT state FROM orch_outbox WHERE effect_id=?').get(oldEffect.effectId)).toMatchObject({ state: 'failed' })
  })
})
