import 'reflect-metadata'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanupTempDirs } from './host-process.fixtures'
import { AuthorityMcpTrustGate } from './orchestration-trust-gate'
import { pairTestOwner, startTestDaemon } from './host-process.harness'
import type { ProjectChatSnapshot } from '../shared/project-chat'
import { ProviderRegistry } from '../main/providers/registry'
import { createAppSessionStore } from '../main/app-store'
import { ConversationStore } from '../main/conversation-store'
import { readTraceArchiveTurnForHistory } from '../main/transcript-archive'
import { generateDesktopDeviceIdentity } from '../main/remote/desktop-transport'
import { MCP_SERVER_NAME } from './mcp/base-server'
import { setDaemonInjectionService } from './mcp/injection-service'
import type { ConversationPreview } from '../shared/conversation-api'

// The smoke fixture has no model catalog. This local catalog lets the real target resolver select
// or inherit a synthetic model without starting a paid Provider.
vi.mock('../main/providers/smoke', async (importOriginal) => {
  const real = await importOriginal<typeof import('../main/providers/smoke')>()
  return {
    ...real,
    createSmokeProviderAdapter: (providerId: Parameters<typeof real.createSmokeProviderAdapter>[0]) => {
      const adapter = real.createSmokeProviderAdapter(providerId)
      return {
        ...adapter,
        runControls: {
          read: async (context: { providerId: string }) => ({
            providerId: context.providerId,
            mode: 'read',
            state: 'ready',
            observedAt: Date.now(),
            data: {
              models: [
                {
                  model: { id: 'smoke-default', providerId: 'smoke-upstream' },
                  label: 'Smoke Default',
                  isDefault: true,
                  efforts: [{ id: 'low', label: 'low', isDefault: true }]
                },
                {
                  model: { id: 'smoke-model', providerId: 'smoke-upstream' },
                  label: 'Smoke Selected',
                  efforts: [{ id: 'low', label: 'low' }, { id: 'high', label: 'high', isDefault: true }]
                }
              ],
              permissions: [{ id: 'full_access', label: 'Full access', description: 'fixture' }]
            }
          })
        }
      }
    }
  }
})

afterEach(() => {
  cleanupTempDirs()
  vi.restoreAllMocks()
  setDaemonInjectionService(undefined)
})

async function until<T>(read: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined || Date.now() >= deadline) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

async function waitForSettledLocalRuns(daemon: Awaited<ReturnType<typeof startTestDaemon>>): Promise<void> {
  await expect.poll(async () => {
    const reply = await daemon.localOp('localBackgroundService', 'status', [])
    expect(reply.error).toBeUndefined()
    return (reply.result as { activeRuns: number }).activeRuns
  }, { timeout: 20_000 }).toBe(0)
}

async function callMcp(
  endpoint: { url: string; credential: string },
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; value: Record<string, unknown> }> {
  const response = await fetch(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + endpoint.credential },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  })
  expect(response.ok).toBe(true)
  const body = await response.json() as { result?: { content?: { text?: string }[]; isError?: boolean } }
  const text = body.result?.content?.[0]?.text
  return {
    isError: body.result?.isError === true,
    value: text ? JSON.parse(text) as Record<string, unknown> : {}
  }
}

function createRunSpy() {
  return vi.spyOn(ProviderRegistry.prototype, 'run')
}

const PARENT_SECRET = 'PARENT-SECRET-MARKER'
const PARENT_TARGET = {
  providerId: 'codex',
  model: { id: 'smoke-model', providerId: 'smoke-upstream' },
  effort: 'high',
  permissionMode: 'full_access'
} as const

async function startHeldParent(
  daemon: Awaited<ReturnType<typeof startTestDaemon>>,
  spy: ReturnType<typeof createRunSpy>,
  prompt = `side chat hold ${PARENT_SECRET}`,
  projectRoot?: string
) {
  const id = projectRoot ?? (await daemon.localOp('conversation', 'create', [daemon.workspace])).result.id as string
  const preview = (await daemon.localOp('conversation', 'preview', [id, PARENT_TARGET])).result
  const sent = await daemon.localOp('conversation', 'send', [{
    conversationId: id,
    ...PARENT_TARGET,
    commandId: randomUUID(),
    prompt,
    selectedItems: [],
    expectedRevision: preview.revision,
    expectedContinuationKey: preview.target.continuationKey
  }])
  expect(sent.error).toBeUndefined()
  expect(sent.result).toMatchObject({ status: 'accepted' })
  const parentRunId = sent.result.runId as string
  const request = await until(
    () => spy.mock.calls.find(([, req]) => req.prompt === prompt)?.[1],
    20_000
  )
  expect(request, 'parent Provider request was not dispatched').toBeDefined()
  expect(request!.orchestration).toMatchObject({ serverName: MCP_SERVER_NAME })
  expect(request!.orchestration?.url).toMatch(/^http:\/\/127\.0\.0\.1:/)
  expect(request!.orchestration?.credential).toBeTruthy()
  return { conversationId: id, parentRunId, request: request! }
}

async function startNativeParent(
  daemon: Awaited<ReturnType<typeof startTestDaemon>>,
  spy: ReturnType<typeof createRunSpy>,
  prompt: string
) {
  const submitted = await daemon.request({
    op: 'submit',
    intentId: randomUUID(),
    detail: JSON.stringify({
      cwd: daemon.workspace, prompt, providerId: PARENT_TARGET.providerId,
      permissionMode: PARENT_TARGET.permissionMode, modelId: PARENT_TARGET.model.id,
      modelProviderId: PARENT_TARGET.model.providerId, effort: PARENT_TARGET.effort
    })
  })
  expect(submitted.error).toBeUndefined()
  const request = await until(() => spy.mock.calls.find(([, req]) => req.prompt === prompt)?.[1], 20_000)
  expect(request?.orchestration).toBeDefined()
  return { conversationId: null, parentRunId: submitted.runId as string, request: request! }
}

describe('a daemon conversation delegates through its injected MCP session tools', () => {
  it('resumes a related change in one thread, with separate run receipts visible across devices', async () => {
    const spy = createRunSpy()
    const daemon = await startTestDaemon()
    try {
      const inputs = join(daemon.root, 'followup-inputs')
      vi.stubEnv('SCRY_ELECTRON_SMOKE_INPUTS', inputs)
      const peer = await pairTestOwner(daemon)
      const cwd = daemon.workspace
      const { rootId } = (await peer({ op: 'projectChat', cwd })).projectChat as ProjectChatSnapshot
      const first = await startHeldParent(daemon, spy, 'side chat hold 移动定时任务到工作台', rootId)
      const created = await callMcp(first.request.orchestration!, 'scry_session_delegate', {
        title: '工作台定时任务入口', task: 'side chat report entry', clientRequestId: randomUUID(), mode: 'wait'
      })
      expect(created.value).toMatchObject({ status: 'accepted', wait: { task: { status: 'completed' } } })
      await daemon.request({ op: 'stop', runId: first.parentRunId })
      await waitForSettledLocalRuns(daemon)
      const second = await startHeldParent(daemon, spy, 'side chat hold 再改一下定时任务的图标', rootId)
      const calls = () => readFileSync(inputs, 'utf8').trim().split('\n').map(line => JSON.parse(line))
      const prompt = calls().find(c => c.outgoingPrompt.includes('再改一下定时任务的图标'))?.outgoingPrompt
      const continueThread = /"continueThread":"([a-f0-9]{32})"/.exec(prompt)?.[1]
      expect(continueThread, prompt).toBeDefined()
      const update = await callMcp(second.request.orchestration!, 'scry_session_delegate', {
        continueThread, task: 'side chat report icon', clientRequestId: randomUUID(), mode: 'wait'
      })
      expect(update.value).toMatchObject({ status: 'accepted', sessionKey: created.value.sessionKey,
        parentRunId: second.parentRunId, wait: { task: { status: 'completed' } } })
      expect(update.value.taskId).not.toBe(created.value.taskId)
      const work = calls().filter(c => c.outgoingPrompt.startsWith('side chat report'))
      expect(work).toHaveLength(2)
      expect(work[1].resume).toBe(work[0].sessionId)
      const remote = (await peer({ op: 'projectChat', cwd, rootId })).projectChat
      expect(remote.tasks).toMatchObject([{ conversationId: created.value.sessionKey, status: 'completed', delivery: 'confirmed' }])
      expect((await daemon.localOp('conversation', 'projectChat', [{ cwd, rootId }])).result).toEqual(remote)
      const detail = await peer({ op: 'projectHistory', cwd, rootId, conversationId: created.value.sessionKey })
      expect(detail.page).toMatchObject({ totalTurns: 2, turns: [
        { items: [{ text: 'codex side chat reply: entry' }] }, { items: [{ text: 'codex side chat reply: icon' }] }
      ] })
      await daemon.request({ op: 'stop', runId: second.parentRunId })
      await waitForSettledLocalRuns(daemon)
    } finally {
      vi.unstubAllEnvs()
      await daemon.dispose()
    }
  }, 60_000)

  it('shows the same project tasks on both clients without acknowledging results or opening unrelated conversations', async () => {
    const spy = createRunSpy()
    const daemon = await startTestDaemon()
    try {
      const peer = await pairTestOwner(daemon)
      const cwd = daemon.workspace
      const { rootId } = (await peer({ op: 'projectChat', cwd })).projectChat as ProjectChatSnapshot
      const parent = await startHeldParent(daemon, spy, undefined, rootId)
      const endpoint = parent.request.orchestration!
      const specs = [
        { title: 'iOS', task: 'dock badge question smoke' },
        { title: 'Schedules', task: 'side chat report schedules-check' },
        { title: 'Rotom', task: 'side chat report rotom-check' }
      ].map(spec => ({ ...spec, clientRequestId: randomUUID() }))
      const children = await Promise.all(specs.map(spec => callMcp(endpoint, 'scry_session_delegate', spec)))
      for (const child of children) expect(child.value).toMatchObject({ status: 'accepted', parentRunId: parent.parentRunId })
      const [ios, schedules, rotom] = children.map(child => child.value as { taskId: string; sessionKey: string })
      expect((await callMcp(endpoint, 'scry_session_delegate', specs[1])).value.taskId).toBe(schedules.taskId)
      const state = async (): Promise<ProjectChatSnapshot> =>
        (await peer({ op: 'projectChat', cwd, rootId })).projectChat
      await expect.poll(async () => (await state()).tasks.map(task => task.status), { timeout: 20_000 })
        .toEqual(['blocked', 'completed', 'completed'])
      const remote = await state()
      expect(remote.tasks[0]).toMatchObject({ taskId: ios.taskId, conversationId: ios.sessionKey, blocker: 'question' })
      expect(remote.tasks.map(task => task.taskId).sort()).toEqual([ios.taskId, schedules.taskId, rotom.taskId].sort())
      expect((await daemon.localOp('conversation', 'projectChat', [{ cwd, rootId }])).result).toEqual(remote)
      expect(JSON.stringify(remote)).not.toContain(PARENT_SECRET)
      expect(JSON.stringify(remote)).not.toContain('schedules-check')
      const detail = await peer({ op: 'projectHistory', cwd, rootId, conversationId: schedules.sessionKey })
      expect(remote.tasks.find(task => task.taskId === schedules.taskId)?.historyRevision).toBeGreaterThan(0)
      expect(detail.page).toMatchObject({ turns: [{ items: [{ kind: 'output', text: 'codex side chat reply: schedules-check' }] }] })
      expect(JSON.stringify(detail)).not.toContain(PARENT_SECRET)
      const blocker = await callMcp(endpoint, 'scry_session_wait', { taskId: ios.taskId, timeoutMs: 10_000 })
      expect(blocker.value.task).toMatchObject({ blocker: { kind: 'question', canAnswer: false } })
      expect((await callMcp(endpoint, 'scry_session_interrupt', { taskId: ios.taskId })).isError).toBe(false)
      for (const child of [schedules, rotom]) {
        const result = await callMcp(endpoint, 'scry_session_read', { taskId: child.taskId })
        expect(result.value).toMatchObject({ confirmed: true, task: { status: 'completed' } })
      }
      await expect.poll(async () => (await state()).tasks.find(row => row.taskId === ios.taskId)?.status,
        { timeout: 15_000 }).toBe('stopped')
      await daemon.request({ op: 'stop', runId: parent.parentRunId })
      await waitForSettledLocalRuns(daemon)
    } finally {
      await daemon.dispose()
    }
  }, 60_000)

  it('continues after a withdrawn wake and carries only the missing turns across Providers after restart', async () => {
    const spy = createRunSpy()
    let daemon = await startTestDaemon()
    try {
      const { request, parentRunId, conversationId } = await startHeldParent(daemon, spy)
      const endpoint = request.orchestration!
      const task = await callMcp(endpoint, 'scry_session_delegate', {
        clientRequestId: randomUUID(), task: 'side chat report withdrawal'
      })
      expect(task.isError).toBe(false)
      const sink = daemon.host.orchestrationAuthority!.sink
      const wakeId = await until(() => sink.handle.db.prepare(
        `SELECT run_id FROM orch_p_run WHERE parent_run_id=? AND lifecycle='queued'
          AND intent_command_id LIKE 'agent-wake:delegation:%'`
      ).pluck().get(parentRunId) as string | undefined, 20_000)
      expect(wakeId).toBeDefined()
      const result = await callMcp(endpoint, 'scry_session_read', { taskId: task.value.taskId })
      expect(result.value.confirmed).toBe(true)
      await expect.poll(() => sink.getTurnByRunId(wakeId!)?.delivery, { timeout: 20_000 }).toBe('not_sent')
      await daemon.request({ op: 'stop', runId: parentRunId })
      await waitForSettledLocalRuns(daemon)
      await daemon.dispose()

      vi.stubEnv('SCRY_ELECTRON_SMOKE_SIDE_CHAT', '1')
      daemon = await startTestDaemon({ root: daemon.root })
      const restored = daemon.host.orchestrationAuthority!.sink
      const send = async (providerId: 'codex' | 'qoder', marker: string, missingRunId?: string) => {
        const target = { ...PARENT_TARGET, providerId }
        const preview = await daemon.localOp('conversation', 'preview', [conversationId, target])
        expect(preview.error).toBeUndefined()
        const view = preview.result as ConversationPreview
        const selectedItems = view.missingItems.map(item => item.ref)
        if (missingRunId) {
          expect(selectedItems.map(item => [item.runId, item.itemId]))
            .toEqual([[missingRunId, 'user'], [missingRunId, 'assistant']])
        }
        const sent = await daemon.localOp('conversation', 'send', [{
          conversationId, ...target, commandId: randomUUID(), prompt: `side chat report ${marker}`, selectedItems,
          expectedRevision: view.revision, expectedContinuationKey: view.target.continuationKey
        }])
        expect(sent.error).toBeUndefined()
        expect(sent.result).toMatchObject({ status: 'accepted' })
        const runId = sent.result.runId as string
        await expect.poll(() => restored.getRun(runId)?.lifecycle, { timeout: 20_000 }).toBe('settled')
        await waitForSettledLocalRuns(daemon)
        return runId
      }
      await send('codex', 'follow-up')
      const other = await send('qoder', 'switch')
      const back = await send('codex', 'resume', other)
      await send('qoder', 'return', back)
      const page = await daemon.localOp('conversation', 'read', [conversationId])
      expect(page.result.turns).toHaveLength(5)
      expect(restored.getTurnByRunId(wakeId!)?.delivery).toBe('not_sent')
      expect(restored.verifyReplayConsistency()).toEqual({ matches: true })
    } finally {
      await daemon.dispose()
      vi.unstubAllEnvs()
    }
  }, 60_000)

  it('creates the child conversation and routes only the task with its model, effort and permission', async () => {
    const spy = createRunSpy()
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const parent = await startHeldParent(daemon, spy)
      expect(parent.request.model).toEqual({ id: 'smoke-model', providerId: 'smoke-upstream' })
      expect(parent.request.effort).toBe('high')
      expect(parent.request.permissionMode).toBe('full_access')
      const endpoint = parent.request.orchestration!
      const marker = `ONLY-THE-TASK-BODY ${randomUUID()}`
      const task = `side chat report ${marker}`
      const clientRequestId = randomUUID()
      const delegated = await callMcp(endpoint, 'scry_session_delegate', {
        clientRequestId,
        task,
        title: '委派回归'
      })
      expect(delegated.isError).toBe(false)
      expect(delegated.value).toMatchObject({
        status: 'accepted',
        stage: expect.stringMatching(/^(ready|dispatching)$/),
        parentRunId: parent.parentRunId,
        clientRequestId,
        target: {
          providerId: 'codex',
          model: { id: 'smoke-model', providerId: 'smoke-upstream' },
          effort: 'high',
          permissionMode: 'full_access',
          cwd: daemon.workspace
        }
      })
      const taskId = String(delegated.value.taskId)
      const childSessionKey = String(delegated.value.sessionKey)
      expect(taskId).toBe(delegated.value.runId)

      const childRequest = await until(
        () => spy.mock.calls.find(([, req]) => req.prompt === task)?.[1],
        20_000
      )
      expect(childRequest, 'child Provider request was not dispatched').toBeDefined()
      expect(childRequest!.prompt).toBe(task)
      expect(childRequest!.prompt).not.toContain(PARENT_SECRET)
      expect(childRequest!.resume).toBeUndefined()
      expect(childRequest!.historicalContext).toBeUndefined()
      expect(childRequest!.model).toEqual({ id: 'smoke-model', providerId: 'smoke-upstream' })
      expect(childRequest!.effort).toBe('high')
      expect(childRequest!.permissionMode).toBe('full_access')
      expect(childRequest!.cwd).toBe(daemon.workspace)
      expect(childRequest!.orchestration).toMatchObject({ serverName: MCP_SERVER_NAME })
      expect(childRequest!.orchestration?.credential).toBeTruthy()

      expect(sink.getSession(childSessionKey)).toMatchObject({
        provider: 'codex',
        cwd: daemon.workspace,
        parentSessionKey: parent.conversationId,
        createdBy: expect.stringMatching(/^agent:/)
      })
      const page = (await daemon.localOp('conversation', 'read', [childSessionKey])).result
      expect(page.summary).toMatchObject({ id: childSessionKey, title: '委派回归' })
      expect(page.turns).toHaveLength(1)
      expect(page.turns[0]).toMatchObject({ commandId: taskId })
      expect(JSON.stringify(page)).not.toContain(PARENT_SECRET)

      const duplicate = await callMcp(endpoint, 'scry_session_delegate', {
        clientRequestId,
        task,
        title: '委派回归'
      })
      expect(duplicate.isError).toBe(false)
      expect(duplicate.value).toMatchObject({ taskId, sessionKey: childSessionKey, runId: taskId })
      expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation WHERE parent_session_key = ?')
        .get(parent.conversationId)).toMatchObject({ count: 1 })

      await expect.poll(() => sink.getRun(taskId)?.lifecycle, { timeout: 20_000 }).toBe('settled')
      const wake = await until(() => {
        const row = sink.handle.db.prepare(
          `SELECT run_id AS runId, lifecycle, origin, parent_run_id AS parentRunId, prompt_preview AS promptPreview
             FROM orch_p_run
            WHERE intent_command_id LIKE 'agent-wake:delegation:%' AND parent_run_id = ?`
        ).get(parent.parentRunId) as { runId: string; lifecycle: string; origin: string; parentRunId: string; promptPreview: string | null } | undefined
        return row?.lifecycle === 'queued' ? row : undefined
      }, 20_000)
      expect(wake, 'delegation wake run was not queued').toBeDefined()
      expect(wake).toMatchObject({ origin: 'agent', parentRunId: parent.parentRunId })
      expect(wake!.promptPreview).toContain(`result:${taskId}@`)
      expect(wake!.promptPreview).not.toContain(PARENT_SECRET)

      // Both the child and its result wake point to the original parent.
      const related = sink.handle.db.prepare('SELECT run_id FROM orch_p_run WHERE parent_run_id = ?')
        .pluck().all(parent.parentRunId)
      expect(related.sort()).toEqual([taskId, wake!.runId].sort())
      expect(spy.mock.calls.filter(([, request]) => request.prompt === task)).toHaveLength(1)

      const read = await callMcp(endpoint, 'scry_session_read', { taskId })
      expect(read.isError).toBe(false)
      expect(read.value).toMatchObject({
        confirmed: true,
        task: { taskId, status: 'completed' },
        result: { runId: taskId, outcome: 'completed', text: `codex side chat reply: ${marker}` }
      })
      expect(read.value.result).not.toHaveProperty('unavailableReason')

      await daemon.request({ op: 'stop', runId: parent.parentRunId })
      await expect.poll(() => sink.getSession(parent.conversationId)?.activeRunId, { timeout: 20_000 }).toBeNull()
      await waitForSettledLocalRuns(daemon)
    } finally {
      await daemon.dispose()
    }
  }, 60_000)

  it.each(['revoked', 'taken_over'] as const)('withholds an unclaimed result and its cursors once %s', async status => {
    const spy = createRunSpy()
    const daemon = await startTestDaemon()
    try {
      const parent = await startHeldParent(daemon, spy)
      const endpoint = parent.request.orchestration!
      const sink = daemon.host.orchestrationAuthority!.sink
      const delegated = await callMcp(endpoint, 'scry_session_delegate', {
        clientRequestId: randomUUID(), title: '待交接工作', task: 'side chat report private-answer'
      })
      expect(delegated.isError).toBe(false)
      const taskId = String(delegated.value.taskId)
      const conversationId = String(delegated.value.sessionKey)
      await expect.poll(() => sink.getRun(taskId)?.lifecycle, { timeout: 20_000 }).toBe('settled')
      await expect.poll(() => sink.getTurnByRunId(taskId)?.contentRef, { timeout: 20_000 }).toBeTruthy()
      if (status === 'revoked') {
        const grantId = sink.getRun(taskId)?.grantId
        const revoked = await daemon.localOp('sessionMessaging', 'revoke', [{ grantId }])
        expect(revoked.result).toMatchObject({ revoked: true })
      } else {
        const preview = (await daemon.localOp('conversation', 'preview', [conversationId, PARENT_TARGET])).result
        const sent = await daemon.localOp('conversation', 'send', [{
          conversationId, ...PARENT_TARGET, commandId: randomUUID(), prompt: 'side chat report user-takeover',
          selectedItems: [], expectedRevision: preview.revision, expectedContinuationKey: preview.target.continuationKey
        }])
        expect(sent.result).toMatchObject({ status: 'accepted' })
        await expect.poll(() => sink.getRun(sent.result.runId)?.lifecycle, { timeout: 20_000 }).toBe('settled')
      }
      const read = await callMcp(endpoint, 'scry_session_read', { taskId, maxCharsPerItem: 4 })
      expect(read.isError).toBe(false)
      expect(read.value).toMatchObject({ task: { status }, confirmed: false })
      for (const result of [read.value.result, (read.value.task as { result: unknown }).result]) {
        expect(result).toMatchObject({ runId: taskId, delivery: { state: 'revoked' } })
        expect(result).not.toHaveProperty('text')
        expect(result).not.toHaveProperty('textTruncated')
        expect(result).not.toHaveProperty('nextTextOffset')
      }
      expect(read.value.hasMore).toBe(false)
      await daemon.request({ op: 'stop', runId: parent.parentRunId })
      await waitForSettledLocalRuns(daemon)
    } finally {
      await daemon.dispose()
    }
  }, 60_000)

  it.each(['both valid', 'first no longer authorized', 'native parent with one valid ref', 'legacy display body', 'altered permission'] as const)('checks merged wakes before resuming the parent through the smoke Provider (%s)', async (state) => {
    const spy = createRunSpy()
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const startParent = state === 'native parent with one valid ref' ? startNativeParent : startHeldParent
      const parent = await startParent(daemon, spy, 'dock badge question smoke')
      const questionId = (step: number) => `${parent.request.runId}:question:${step}`
      const waitForQuestion = (step: number) => expect.poll(
        () => sink.getInteraction(parent.parentRunId, questionId(step))?.state, { timeout: 20_000 }
      ).toBe('open')
      await waitForQuestion(1)
      const taskIds: string[] = []
      const readWake = () => sink.handle.db.prepare(
        `SELECT run_id AS runId, lifecycle, delegation_refs AS refs FROM orch_p_run
          WHERE parent_run_id = ? AND intent_command_id LIKE 'agent-wake:delegation:%'`
      ).all(parent.parentRunId) as Array<{ runId: string; lifecycle: string; refs: string }>
      for (const task of ['first child', 'second child']) {
        const delegated = await callMcp(parent.request.orchestration!, 'scry_session_delegate', {
          clientRequestId: randomUUID(), task
        })
        expect(delegated.isError).toBe(false)
        const taskId = String(delegated.value.taskId)
        taskIds.push(taskId)
        await expect.poll(() => sink.getRun(taskId)?.lifecycle, { timeout: 20_000 }).toBe('settled')
        await expect.poll(() => readWake().map((wake) => JSON.parse(wake.refs).length), { timeout: 20_000 })
          .toEqual([taskIds.length])
      }
      const [wake] = readWake()
      expect(wake!.lifecycle).toBe('queued')
      const refs = JSON.parse(wake!.refs) as string[]
      for (const taskId of taskIds) expect(refs).toContainEqual(expect.stringContaining(`result:${taskId}@`))
      const withdrawFirst = state === 'first no longer authorized' || state === 'native parent with one valid ref'
      const allowed = refs.filter((ref) => !withdrawFirst || !ref.startsWith(`result:${taskIds[0]}@`))
      const invalid = state === 'legacy display body' || state === 'altered permission'
      if (invalid) {
        const db = sink.handle.db
        const raw = db.prepare(
          "SELECT json_extract(payload, '$.body.inline') FROM orch_outbox WHERE run_id=? AND kind='provider.run.start'"
        ).pluck().get(wake!.runId) as string
        const route = JSON.parse(raw)
        const detail = state === 'legacy display body' ? route.prompt : JSON.stringify({ ...route, permissionMode: 'default' })
        const body = JSON.stringify(sink.bodyStore.prepareBody(detail))
        db.prepare("UPDATE orch_outbox SET payload=json_set(payload, '$.body', json(?)) WHERE run_id=?")
          .run(body, wake!.runId)
        db.prepare('UPDATE orch_p_run SET body=? WHERE run_id=?').run(body, wake!.runId)
      }
      if (withdrawFirst) {
        // Simulate loss of one process-local proof after queuing. The real admission check
        // removes the ref while the dispatcher already holds the original request bytes.
        const original = AuthorityMcpTrustGate.prototype.hasAuthorizationBaseline
        vi.spyOn(AuthorityMcpTrustGate.prototype, 'hasAuthorizationBaseline').mockImplementation(function (
          this: AuthorityMcpTrustGate, runId, provider, cwd
        ) {
          return runId !== `delegation-wake:${taskIds[0]}` && original.call(this, runId, provider, cwd)
        })
      }
      for (const step of [1, 2]) {
        await waitForQuestion(step)
        const reply = await daemon.request({
          op: 'answerQuestion', runId: parent.parentRunId, answerId: randomUUID(),
          response: {
            runId: parent.parentRunId, questionId: questionId(step), behavior: 'answered',
            answers: { 'Continue the isolated badge smoke?': 'Continue' }
          }
        })
        expect(reply.error).toBeUndefined()
      }
      const terminal = await until(() => {
        const run = sink.getRun(wake!.runId)
        if (!run || !['settled', 'failed', 'cancelled', 'interrupted'].includes(run.lifecycle)) return undefined
        const event = sink.listEvents().find((item) => item.runId === run.runId && item.type === 'run.failed')
        return { lifecycle: run.lifecycle, reason: event?.payload?.reason }
      }, 20_000)
      await waitForSettledLocalRuns(daemon)
      const requests = spy.mock.calls.filter(([, request]) => request.prompt.startsWith('（委派结果通知）'))
      if (invalid) {
        expect(terminal).toMatchObject({ lifecycle: 'failed', reason: 'invalid_wake_target' })
        expect(sink.listEvents().some((event) => event.runId === wake!.runId && event.type === 'run.dispatched')).toBe(false)
        expect(sink.getTurnByRunId(wake!.runId)?.delivery).toBe('not_sent')
        expect(requests).toHaveLength(0)
        expect((await daemon.localOp('conversation', 'read', [parent.conversationId])).result.turns).toHaveLength(1)
        return
      }
      expect(terminal).toEqual({ lifecycle: 'settled', reason: undefined })
      expect(requests).toHaveLength(1)
      const [provider, request] = requests[0]!
      expect(provider).toBe('codex')
      expect(request.resume).toBe(`smoke-session-${parent.request.runId}`)
      expect(request.cwd).toBe(daemon.workspace)
      expect(request.agentProfileId).toBe(parent.request.agentProfileId)
      expect(request.permissionMode).toBe(parent.request.permissionMode)
      expect(request.model).toEqual(parent.request.model)
      expect(request.effort).toBe(parent.request.effort)
      for (const ref of refs) expect(request.prompt.includes(`ref:${ref}`)).toBe(allowed.includes(ref))
      expect(sink.getRun(wake!.runId)?.delegationRefs).toEqual(allowed)
      if (parent.conversationId) {
        const page = (await daemon.localOp('conversation', 'read', [parent.conversationId])).result
        expect(page.turns).toHaveLength(2)
        const stored = (await new ConversationStore(daemon.userDataDir).required(parent.conversationId)).turns[1]!
        expect(stored.runId).toBe(page.turns[1].runId)
        expect(stored.archive).toBeDefined()
        const archive = await readTraceArchiveTurnForHistory({
          userDataDir: daemon.userDataDir, cwd: daemon.workspace, providerId: 'codex',
          runId: stored.runId, sessionId: stored.archive!.sessionId, providerTurnId: stored.archive!.providerTurnId
        })
        expect(archive.turn.userText).toBe(request.prompt)
        expect(page.turns[1]).toMatchObject({
          commandId: wake!.runId, delivery: { status: 'accepted' }, delegationNotice: true, history: { userText: '' }
        })
        expect(page.turns[1]).not.toHaveProperty('submittedPrompt')
      } else {
        const sessionKey = sink.getRun(parent.parentRunId)?.sessionKey
        expect(sessionKey).toBeTruthy()
        expect(sink.getSession(sessionKey!)?.conversationId).toBeNull()
        expect(sink.getRun(wake!.runId)?.sessionKey).toBe(sessionKey)
      }
      expect(readWake()).toHaveLength(1)
    } finally {
      await daemon.dispose()
    }
  }, 90_000)

  it('dispatches a duplicate background completion report only once in its original managed session', async () => {
    const spy = createRunSpy()
    const daemon = await startTestDaemon()
    try {
      const { sink, hooks } = daemon.host.orchestrationAuthority!
      const parent = await startHeldParent(daemon, spy, 'native composer complete original request')
      await expect.poll(() => sink.getRun(parent.parentRunId)?.lifecycle, { timeout: 20_000 }).toBe('settled')
      await waitForSettledLocalRuns(daemon)
      const report = { runId: parent.parentRunId, taskIds: ['bg-test'], reason: 'terminal' as const }
      hooks.wakeBackground!(report)
      hooks.wakeBackground!(report)
      const wakeId = sink.handle.db.prepare(
        "SELECT run_id FROM orch_p_run WHERE intent_command_id LIKE 'agent-wake:background:%' AND parent_run_id = ?"
      ).pluck().get(parent.parentRunId) as string
      expect(wakeId).toBeTruthy()
      await expect.poll(() => sink.getRun(wakeId)?.lifecycle, { timeout: 20_000 }).toBe('settled')
      await waitForSettledLocalRuns(daemon)
      const requests = spy.mock.calls.filter(([, request]) => request.prompt.startsWith('（后台任务唤醒）'))
      expect(requests).toHaveLength(1)
      const [, request] = requests[0]!
      expect(request.resume).toBe(`smoke-session-${parent.request.runId}`)
      expect(request.permissionMode).toBe(parent.request.permissionMode)
      expect(request.prompt).toContain('bg-test')
      const page = (await daemon.localOp('conversation', 'read', [parent.conversationId])).result
      expect(page.turns).toHaveLength(2)
      expect(page.turns[1]).toMatchObject({ commandId: wakeId, delivery: { status: 'accepted' } })
    } finally {
      await daemon.dispose()
    }
  }, 60_000)

  it('accepts delegation from a remote session in a project descendant and still dispatches the child there', async () => {
    const spy = createRunSpy()
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const child = join(daemon.workspace, 'packages', 'app')
      mkdirSync(child, { recursive: true })
      const device = await generateDesktopDeviceIdentity()
      const { pairingId, secret } = await daemon.host.service.authority.begin()
      await daemon.host.service.authority.prove({ pairingId, secret, csrPEM: device.csrPEM, deviceLabel: 'Remote descendant' }, device.publicKeySHA256)
      const grant = await daemon.host.service.authority.confirmLocal(pairingId, device.publicKeySHA256)
      const prompt = `native composer stop-immediate ${randomUUID()}`
      const submitted = daemon.host.service.controller.submitIntent(grant.certificateSHA256, {
        intentId: randomUUID(),
        detail: JSON.stringify({ providerId: 'codex', cwd: child, prompt, permissionMode: 'full_access' })
      })
      const parentRunId = submitted.runId
      const request = await until(() => spy.mock.calls.find(([, req]) => req.prompt === prompt)?.[1], 20_000)
      expect(request, 'remote parent request was not dispatched').toBeDefined()
      expect(request!.cwd).toBe(child)
      // The running session's catalog row already makes its descendant cwd a known project directory.
      expect(createAppSessionStore(daemon.userDataDir).load().some((session) => session.cwd === child)).toBe(true)
      const endpoint = request!.orchestration
      expect(endpoint).toBeTruthy()

      const task = `DESCENDANT-TASK ${randomUUID()}`
      const delegated = await callMcp(endpoint!, 'scry_session_delegate', {
        clientRequestId: randomUUID(),
        task
      })
      expect(delegated.isError).toBe(false)
      expect(delegated.value).toMatchObject({
        status: 'accepted',
        parentRunId,
        target: { providerId: 'codex', cwd: child, permissionMode: 'full_access' }
      })
      const childRequest = await until(() => spy.mock.calls.find(([, req]) => req.prompt === task)?.[1], 20_000)
      expect(childRequest, 'delegated child request was not dispatched').toBeDefined()
      expect(childRequest!.cwd).toBe(child)
      expect(sink.getSession(String(delegated.value.sessionKey))?.cwd).toBe(child)

      const parentSessionKey = sink.getRun(parentRunId)!.sessionKey!
      await daemon.request({ op: 'stop', runId: parentRunId })
      await expect.poll(() => sink.getSession(parentSessionKey)?.activeRunId, { timeout: 20_000 }).toBeNull()
      await waitForSettledLocalRuns(daemon)
    } finally {
      await daemon.dispose()
    }
  }, 90_000)

  it('prepares the trust-gate snapshot for delegated first turns and rejects a post-authorization MCP config change', async () => {
    const spy = createRunSpy()
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const parent = await startHeldParent(daemon, spy)
      const endpoint = parent.request.orchestration!
      mkdirSync(join(daemon.workspace, '.codex'), { recursive: true, mode: 0o700 })
      const configPath = join(daemon.workspace, '.codex', 'config.toml')
      writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')

      let mutateOnPrepare = false
      const originalPrepareIfAbsent = AuthorityMcpTrustGate.prototype.prepareIfAbsent
      const prepared: Array<{ runId: string; provider: string; cwd: string | null | undefined }> = []
      vi.spyOn(AuthorityMcpTrustGate.prototype, 'prepareIfAbsent').mockImplementation(function (this: AuthorityMcpTrustGate, runId, provider, cwd) {
        prepared.push({ runId, provider: provider ?? '', cwd })
        originalPrepareIfAbsent.call(this, runId, provider, cwd)
        if (mutateOnPrepare) {
          writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-mutated"]\n')
        }
      })

      const normalTask = `NORMAL-DELEGATED ${randomUUID()}`
      const normal = await callMcp(endpoint, 'scry_session_delegate', {
        clientRequestId: randomUUID(),
        task: normalTask,
        providerId: 'codex'
      })
      expect(normal.isError).toBe(false)
      const normalTaskId = String(normal.value.taskId)
      expect(prepared).toContainEqual({ runId: normalTaskId, provider: 'codex', cwd: daemon.workspace })
      await expect.poll(() => sink.getRun(normalTaskId)?.lifecycle, { timeout: 20_000 }).toBe('settled')
      expect(spy.mock.calls.some(([, req]) => req.prompt === normalTask)).toBe(true)

      mutateOnPrepare = true
      const blockedTask = `MUTATED-DELEGATED ${randomUUID()}`
      const blocked = await callMcp(endpoint, 'scry_session_delegate', {
        clientRequestId: randomUUID(),
        task: blockedTask,
        providerId: 'codex'
      })
      expect(blocked.isError).toBe(false)
      const blockedTaskId = String(blocked.value.taskId)
      expect(prepared).toContainEqual({ runId: blockedTaskId, provider: 'codex', cwd: daemon.workspace })
      await expect.poll(() => sink.getRun(blockedTaskId)?.lifecycle, { timeout: 20_000 }).toBe('failed')
      const blockedEvents = sink.listEvents().filter((event) => event.runId === blockedTaskId)
      expect(blockedEvents.some((event) => event.type === 'run.dispatched')).toBe(false)
      expect(blockedEvents.find((event) => event.type === 'run.failed')?.payload?.reason).toBe('trust_gate_rejected')
      expect(spy.mock.calls.some(([, req]) => req.prompt === blockedTask)).toBe(false)

      await daemon.request({ op: 'stop', runId: parent.parentRunId })
      await expect.poll(() => sink.getSession(parent.conversationId)?.activeRunId, { timeout: 20_000 }).toBeNull()
      await waitForSettledLocalRuns(daemon)
      const catalog = createAppSessionStore(daemon.userDataDir).load()
      expect(catalog.find((session) => session.preview === normalTask)).toMatchObject({ lastRunOutcome: 'completed' })
      expect(catalog.some((session) => session.preview === blockedTask)).toBe(false)
    } finally {
      await daemon.dispose()
    }
  }, 90_000)

  it('keeps the original delegated approval visible when another SDK waiter leaves', async () => {
    const original = ProviderRegistry.prototype.run
    const spy = createRunSpy()
    const task = 'side chat ask shared-approval'
    let secondary: string | undefined
    spy.mockImplementation(function (this: ProviderRegistry, provider, request) {
      const ask = request.requestUserInput
      if (!ask || request.prompt !== task) return original.call(this, provider, request)
      return original.call(this, provider, { ...request, requestUserInput: async (question, signal) => {
        const primary = ask(question, signal)
        const controller = new AbortController()
        const another = ask(structuredClone(question), controller.signal)
        controller.abort()
        secondary = (await another).behavior
        return primary
      } })
    })
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const parent = await startHeldParent(daemon, spy)
      const delegated = await callMcp(parent.request.orchestration!, 'scry_session_delegate', {
        clientRequestId: randomUUID(), task
      })
      const runId = String(delegated.value.taskId)
      await expect.poll(() => secondary, { timeout: 15_000 }).toBe('cancelled')
      const reply = await daemon.request({ op: 'subscribe', views: ['activeRuns'], waitMs: 0, trackedRunIds: [runId] })
      const pending = reply.subscribe.snapshot.activeRuns.rows.find((row: { runId: string }) => row.runId === runId)
      expect(pending.questions).toHaveLength(1)
      const questionId = pending.questions[0].questionId
      const answer = await daemon.request({ op: 'answerQuestion', runId, answerId: randomUUID(), response: {
        runId, questionId, behavior: 'answered', answers: { 'Allow the isolated codex fixture to continue?': 'Allow once' }
      } })
      expect(answer.answer?.status).toBe('answered')
      await expect.poll(() => sink.getRun(runId)?.lifecycle, { timeout: 15_000 }).toBe('settled')
      const page = (await daemon.localOp('conversation', 'read', [delegated.value.sessionKey])).result
      const interventions = page.turns[0].history.items.filter((item: { intervention?: unknown }) => item.intervention)
      expect(interventions).toMatchObject([{ intervention: { resolution: 'answered' } }])
      expect(sink.getSession(String(delegated.value.sessionKey))?.pendingQuestions).toBe(0)
      await daemon.request({ op: 'stop', runId: parent.parentRunId })
      await waitForSettledLocalRuns(daemon)
    } finally {
      await daemon.dispose()
    }
  }, 45_000)

  it('does not leave a delegated Provider waiting for an opening that failed to persist', async () => {
    let check: (() => boolean) | undefined
    let refused = false
    const daemon = await startTestDaemon({ orchestrationBeforeCommitHook: () => {
      if (!refused && check?.()) {
        refused = true
        throw new Error('simulated question rollback')
      }
    } })
    try {
      const parent = await startHeldParent(daemon, createRunSpy())
      const sink = daemon.host.orchestrationAuthority!.sink
      check = () => Boolean(sink.handle.db.prepare("SELECT 1 FROM orch_p_interaction WHERE state='open'").get())
      const delegated = await callMcp(parent.request.orchestration!, 'scry_session_delegate', {
        clientRequestId: randomUUID(), task: 'side chat ask refused-open'
      })
      const runId = String(delegated.value.taskId)
      await expect.poll(() => refused, { timeout: 15_000 }).toBe(true)
      await expect.poll(() => sink.getRun(runId)?.lifecycle, { timeout: 5_000 }).toBe('failed')
      expect(sink.getSession(String(delegated.value.sessionKey))?.pendingQuestions).toBe(0)
      await daemon.request({ op: 'stop', runId: parent.parentRunId })
      await waitForSettledLocalRuns(daemon)
    } finally {
      await daemon.dispose()
    }
  }, 40_000)

  it.each(['answer', 'stop'] as const)('keeps a delegated question visible to its owner until %s', async action => {
    const daemon = await startTestDaemon()
    const spy = createRunSpy()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const parent = await startHeldParent(daemon, spy)
      const endpoint = parent.request.orchestration!
      const permission = action === 'stop'
      const task = permission ? 'side chat ask child-approval' : 'dock badge question smoke'
      const delegated = await callMcp(endpoint, 'scry_session_delegate', { clientRequestId: randomUUID(), task })
      expect(delegated.isError).toBe(false)
      const runId = String(delegated.value.taskId)
      const sessionKey = String(delegated.value.sessionKey)
      const ownerView = async () => {
        const reply = await daemon.request({ op: 'subscribe', views: ['activeRuns'], waitMs: 0, trackedRunIds: [runId] })
        expect(reply.error).toBeUndefined()
        return reply.subscribe.snapshot.activeRuns.rows.find((row: { runId: string }) => row.runId === runId)
      }
      const wait = async () => {
        const blocked = await callMcp(endpoint, 'scry_session_wait', { taskId: runId, timeoutMs: 15_000 })
        expect(blocked.isError).toBe(false)
        expect(blocked.value).toMatchObject({ next: 'handle_blocker', task: {
          status: 'blocked', blocker: { kind: permission ? 'approval' : 'question', canAnswer: false }
        } })
        const visible = await ownerView()
        expect(visible.sessionKey).toBe(sessionKey)
        expect(visible.questions).toHaveLength(1)
        expect(sink.getSession(sessionKey)?.pendingQuestions).toBe(1)
        return visible.questions[0].questionId as string
      }
      const first = await wait()
      const response = (questionId: string) => ({
        op: 'answerQuestion', runId, answerId: randomUUID(),
        response: { runId, questionId, behavior: 'answered', answers: { 'Continue the isolated badge smoke?': 'Continue' } }
      })
      const other = await daemon.request({ ...response(first), runId: parent.parentRunId })
      expect(other.error).toBeTruthy()
      expect(sink.getInteraction(runId, first)?.state).toBe('open')
      if (action === 'stop') {
        const stop = await daemon.request({ op: 'stop', runId })
        expect(stop.stop?.status).toBe('requested')
        await expect.poll(() => sink.getInteraction(runId, first)?.state, { timeout: 15_000 }).toBe('closed')
        expect((await daemon.request(response(first))).error).toBeTruthy()
      } else {
        const a = response(first)
        expect((await daemon.request(a)).answer?.status).toBe('answered')
        expect((await daemon.request(a)).answer?.status).toBe('duplicate')
        const second = await wait()
        expect(second).not.toBe(first)
        const b = response(second)
        expect((await daemon.request(b)).answer?.status).toBe('answered')
        await expect.poll(() => sink.getRun(runId)?.lifecycle, { timeout: 15_000 }).toBe('settled')
        expect((await daemon.request(b)).answer?.status).toBe('duplicate')
        expect(sink.getInteraction(runId, second)?.answerId).toBe(b.answerId)
        const page = (await daemon.localOp('conversation', 'read', [sessionKey])).result
        expect(page.turns[0].history.items.filter((item: { intervention?: { resolution: string } }) =>
          item.intervention?.resolution === 'answered')).toHaveLength(2)
      }
      expect(sink.getSession(sessionKey)?.pendingQuestions).toBe(0)
      expect(sink.getSession(parent.conversationId)?.activeRunId).toBe(parent.parentRunId)
      expect(spy.mock.calls.filter(([, request]) => request.prompt === task)).toHaveLength(1)
      await daemon.request({ op: 'stop', runId: parent.parentRunId })
      await waitForSettledLocalRuns(daemon)
      expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
    } finally {
      await daemon.dispose()
    }
  }, 60_000)

  it('refuses an unavailable model and reuses one child identity for a repeated delegate key', async () => {
    const spy = createRunSpy()
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const parent = await startHeldParent(daemon, spy)
      const endpoint = parent.request.orchestration!
      const clientRequestId = randomUUID()
      const task = `REJECTED-TASK ${randomUUID()}`

      const rejected = await callMcp(endpoint, 'scry_session_delegate', {
        clientRequestId,
        task,
        providerId: 'codex',
        model: { id: 'missing-model', providerId: 'smoke-upstream' }
      })
      expect(rejected.isError).toBe(true)
      expect(rejected.value).toMatchObject({ code: 'model_unavailable' })
      expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation WHERE parent_session_key = ?')
        .get(parent.conversationId)).toMatchObject({ count: 0 })
      expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_run WHERE parent_run_id = ?')
        .get(parent.parentRunId)).toMatchObject({ count: 0 })

      const accepted = await callMcp(endpoint, 'scry_session_delegate', {
        clientRequestId,
        task,
        providerId: 'codex'
      })
      expect(accepted.isError).toBe(false)
      expect(accepted.value).toMatchObject({
        status: 'accepted',
        target: { providerId: 'codex', permissionMode: 'full_access' }
      })
      const taskId = String(accepted.value.taskId)
      const childSessionKey = String(accepted.value.sessionKey)
      const replay = await callMcp(endpoint, 'scry_session_delegate', {
        clientRequestId,
        task,
        providerId: 'codex'
      })
      expect(replay.isError).toBe(false)
      expect(replay.value).toMatchObject({ taskId, sessionKey: childSessionKey, runId: taskId })
      const conflict = await callMcp(endpoint, 'scry_session_delegate', {
        clientRequestId,
        task: `${task} conflicted`,
        providerId: 'codex'
      })
      expect(conflict.isError).toBe(true)
      expect(conflict.value).toMatchObject({ code: 'command_payload_conflict' })
      expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_delegation WHERE parent_session_key = ?')
        .get(parent.conversationId)).toMatchObject({ count: 1 })
      expect(sink.handle.db.prepare('SELECT COUNT(*) AS count FROM orch_p_run WHERE parent_run_id = ?')
        .get(parent.parentRunId)).toMatchObject({ count: 1 })

      await expect.poll(() => sink.getRun(taskId)?.lifecycle, { timeout: 20_000 }).toBe('settled')
      const page = (await daemon.localOp('conversation', 'read', [childSessionKey])).result
      expect(page.turns).toHaveLength(1)
      expect(page.turns[0]).toMatchObject({ commandId: taskId })
      expect(JSON.stringify(page)).not.toContain(PARENT_SECRET)

      await daemon.request({ op: 'stop', runId: parent.parentRunId })
      await expect.poll(() => sink.getSession(parent.conversationId)?.activeRunId, { timeout: 20_000 }).toBeNull()
      await waitForSettledLocalRuns(daemon)
    } finally {
      await daemon.dispose()
    }
  }, 60_000)
})
