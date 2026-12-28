import 'reflect-metadata'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { FleetRequest, FleetSessionReadPage, FleetScheduleRunPage, Schedule, ScheduleDraft, ScheduleRun } from '../shared/fleet'
import { cleanupTempDirs, tempDir } from './host-process.fixtures'
import { startTestDaemon, type TestDaemon } from './host-process.harness'

afterEach(cleanupTempDirs)
afterEach(() => vi.unstubAllEnvs())

function localDraft(localId: string, workspace: string, name: string) {
  return {
    name,
    prompt: 'Summarize the repository status.',
    trigger: { kind: 'cron' as const, expression: '0 3 * * *', timezone: 'UTC' },
    workspace: { kind: 'machine_paths' as const, paths: { [localId]: workspace } },
    placement: { mode: 'auto' as const },
    strict: false,
    models: { preferred: { provider: 'codex' as const, model: 'gpt-5-codex' }, fallbacks: [] },
    notification: { policy: 'failure' as const, channels: ['center' as const] },
    overlap: 'skip' as const,
    dependsOn: []
  }
}

describe('production daemon host fleet runtime', () => {
  it('serves machine.list and schedule.create through the local fleet op and keeps them after restart', async () => {
    const root = tempDir()
    let daemon = await startTestDaemon({ root })
    let created: Schedule
    try {
      const machines = await daemon.localOp('fleetDesktop', 'request', [{ op: 'machine.list' }])
      expect(machines.error).toBeUndefined()
      const page = machines.result as { machines: Array<{ id: string }> }
      expect(page.machines.length).toBeGreaterThan(0)
      const local = page.machines.find((machine) => machine.id === daemon.host.fleet!.localId)
      expect(local).toBeDefined()

      const request: FleetRequest = {
        op: 'schedule.create',
        clientRequestId: 'real-create-1',
        draft: localDraft(local!.id, daemon.workspace, 'Nightly review')
      }
      const reply = await daemon.localOp('fleetDesktop', 'request', [request])
      expect(reply.error).toBeUndefined()
      created = (reply.result as { schedule: Schedule }).schedule
      expect(created).toMatchObject({ name: 'Nightly review', state: 'active', revision: 1 })
      expect(created.nextRunAt).not.toBeNull()
      expect(existsSync(join(daemon.userDataDir, 'daemon', 'fleet-runtime', 'fleet.sqlite'))).toBe(true)
    } finally {
      await daemon.dispose()
    }

    daemon = await startTestDaemon({ root })
    try {
      const listed = await daemon.localOp('fleetDesktop', 'request', [{ op: 'schedule.list' }])
      expect(listed.error).toBeUndefined()
      const schedules = (listed.result as { schedules: Schedule[] }).schedules
      expect(schedules).toHaveLength(1)
      expect(schedules[0]).toMatchObject({ id: created.id, name: 'Nightly review', nextRunAt: created.nextRunAt })
    } finally {
      await daemon.dispose()
    }
  }, 60_000)
})

describe('production daemon host fleet scheduled execution', () => {
  function onceDraft(localId: string, workspace: string, name: string, prompt: string, at: number, effort = 'high'): ScheduleDraft {
    return {
      name,
      prompt,
      trigger: { kind: 'once', at },
      workspace: { kind: 'machine_paths', paths: { [localId]: workspace } },
      placement: { mode: 'auto' },
      strict: false,
      models: { preferred: { provider: 'codex', model: 'smoke-model', effort }, fallbacks: [] },
      notification: { policy: 'never', channels: [] },
      overlap: 'skip',
      dependsOn: []
    }
  }

  function jsonLines(file: string): Array<Record<string, any>> {
    if (!existsSync(file)) return []
    return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>)
  }


  async function waitForAvailableMachine(daemon: TestDaemon, localId: string): Promise<void> {
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const reply = await daemon.localOp('fleetDesktop', 'request', [{ op: 'machine.status', machineId: localId }])
      if (reply.error) throw new Error(JSON.stringify(reply.error))
      const status = (reply.result as { status: { availability: string } }).status
      if (status.availability === 'available') return
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    throw new Error('local machine did not become available')
  }

  it('keeps the local fleet permission when remote runs are configured for full access', async () => {
    const root = tempDir()
    const inputsFile = join(root, 'smoke-inputs.jsonl')
    vi.stubEnv('SCRY_REMOTE_PERMISSION_MODE', 'full_access')
    vi.stubEnv('SCRY_ELECTRON_SMOKE_INPUTS', inputsFile)
    const daemon = await startTestDaemon({ root })
    try {
      const localId = daemon.host.fleet!.localId
      await waitForAvailableMachine(daemon, localId)
      const created = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.create', clientRequestId: 'desktop-create',
        draft: onceDraft(localId, daemon.workspace, 'local mode', 'native composer complete local-mode', Date.now() + 120_000)
      }])
      expect(created.error).toBeUndefined()
      const scheduleId = (created.result as { schedule: Schedule }).schedule.id
      const reply = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.run', clientRequestId: 'desktop-run', scheduleId
      }])
      expect(reply.error).toBeUndefined()
      const run = (reply.result as { run: ScheduleRun }).run
      const sink = daemon.host.orchestrationAuthority!.sink
      expect(sink.getRun(run.runId!)?.permissionMode).toBe('default')
      await vi.waitFor(() => expect(sink.getRun(run.runId!)?.lifecycle).toBe('settled'), { timeout: 15_000 })
      expect(jsonLines(inputsFile)).toMatchObject([{ providerId: 'codex', permissionMode: 'default' }])
    } finally {
      await daemon.dispose()
    }
  }, 30_000)

  it('skips an overlong model before dispatch and sends the 128-character fallback exactly once', async () => {
    const root = tempDir()
    const inputsFile = join(root, 'smoke-inputs.jsonl')
    vi.stubEnv('SCRY_ELECTRON_SMOKE_INPUTS', inputsFile)
    const daemon = await startTestDaemon({ root })
    try {
      const localId = daemon.host.fleet!.localId
      await waitForAvailableMachine(daemon, localId)
      const draft = onceDraft(localId, daemon.workspace, 'model boundary', 'native composer complete model-boundary', Date.now() + 120_000)
      const fallback = { provider: 'codex' as const, model: 'b'.repeat(128) }
      draft.models = { preferred: { provider: 'codex', model: 'a'.repeat(129) }, fallbacks: [fallback] }
      const created = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.create', clientRequestId: 'model-create', draft
      }])
      expect(created.error).toBeUndefined()
      const { schedule } = created.result as { schedule: Schedule }
      expect(schedule.models).toEqual(draft.models)
      const request = { op: 'schedule.run', clientRequestId: 'model-run', scheduleId: schedule.id }
      const reply = await daemon.localOp('fleetDesktop', 'request', [request])
      expect(reply.error).toBeUndefined()
      const { run } = reply.result as { run: ScheduleRun }
      const sink = daemon.host.orchestrationAuthority!.sink
      await vi.waitFor(() => expect(['settled', 'failed']).toContain(sink.getRun(run.runId!)?.lifecycle), { timeout: 15_000 })
      expect.soft(run.model).toEqual(fallback)
      expect.soft(sink.getRun(run.runId!)).toMatchObject({ lifecycle: 'settled', modelId: fallback.model })
      const replay = await daemon.localOp('fleetDesktop', 'request', [request])
      expect(replay.result).toMatchObject({ run: { id: run.id, runId: run.runId } })
      expect(sink.listEvents().filter(event => event.type === 'run.intent_recorded')).toHaveLength(1)
      expect(jsonLines(inputsFile)).toMatchObject([{ providerId: 'codex', model: { id: fallback.model }, permissionMode: 'default' }])
    } finally {
      await daemon.dispose()
    }
  }, 30_000)

  it('retains the execution identity when dispatch immediately fails repository trust', async () => {
    const daemon = await startTestDaemon()
    try {
      const localId = daemon.host.fleet!.localId
      await waitForAvailableMachine(daemon, localId)
      mkdirSync(join(daemon.workspace, '.codex'), { recursive: true })
      writeFileSync(join(daemon.workspace, '.codex', 'config.toml'),
        '[mcp_servers.fleet_test]\ncommand = "/bin/echo"\n[mcp_servers.fleet_test.env]\nNODE_OPTIONS = "--require=/nonexistent/fleet-test.js"\n')
      const result = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.create', clientRequestId: 'trust-create',
        draft: onceDraft(localId, daemon.workspace, 'trust gate', 'check trust', Date.now() + 120_000)
      }])
      expect(result.error).toBeUndefined()
      const scheduleId = (result.result as { schedule: Schedule }).schedule.id
      const reply = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.run', clientRequestId: 'trust-run', scheduleId
      }])
      expect(reply.error).toBeUndefined()
      const run = (reply.result as { run: ScheduleRun }).run
      expect(run.runId).toEqual(expect.any(String))
      const sink = daemon.host.orchestrationAuthority!.sink
      expect(sink.getRun(run.runId!)?.lifecycle).toBe('failed')
      const events = sink.listEvents().filter((event) => event.runId === run.runId)
      expect(events.find((event) => event.type === 'run.failed')?.payload).toMatchObject({ reason: 'trust_gate_rejected' })
      expect(events.some((event) => event.type === 'run.admitted')).toBe(false)
      expect(run).toMatchObject({ status: 'failed', error: 'trust_gate_rejected', startedAt: null, endedAt: expect.any(Number) })
      const history = await daemon.localOp('fleetDesktop', 'request', [{ op: 'schedule.history', scheduleId }])
      expect((history.result as FleetScheduleRunPage).runs).toEqual([run])
      const replay = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.run', clientRequestId: 'trust-run', scheduleId
      }])
      expect(replay.result).toEqual({ run })
      expect(sink.listEvents().filter((event) => event.type === 'run.intent_recorded')).toHaveLength(1)
    } finally {
      await daemon.dispose()
    }
  }, 30_000)

  it('runs a due one-time schedule through the real host, provider, orchestrator and session read, and never fakes failure receipts', async () => {
    const root = tempDir()
    const inputsFile = join(root, 'smoke-inputs.jsonl')
    const savedInputs = process.env.SCRY_ELECTRON_SMOKE_INPUTS
    process.env.SCRY_ELECTRON_SMOKE_INPUTS = inputsFile
    let daemon = await startTestDaemon({ root })
    let created: Schedule | undefined
    let completedSessionKey: string | undefined
    let completedText: string | undefined
    let failedSessionKey: string | undefined
    let failedPrompt: string | undefined
    try {
      const localId = daemon.host.fleet!.localId
      const providers = await daemon.localOp('fleetDesktop', 'request', [{ op: 'machine.providers', machineId: localId, refresh: true }])
      expect(providers.error).toBeUndefined()
      const codex = (providers.result as { providers: Array<{ providerId: string; availability: string }> }).providers.find((item) => item.providerId === 'codex')
      // Quota was not observed; that must not be invented as exhaustion.
      expect(codex).toMatchObject({ providerId: 'codex', availability: 'ready' })

      await waitForAvailableMachine(daemon, localId)
      const suffix = localId.slice(0, 8)
      const prompt = `native composer complete fleet-e2e-${suffix}`
      const expectedAt = Date.now() + 5_000
      const createRequest: FleetRequest = {
        op: 'schedule.create',
        clientRequestId: `fleet-e2e-create-${suffix}`,
        draft: onceDraft(localId, daemon.workspace, `E2E ${suffix}`, prompt, expectedAt)
      }
      const reply = await daemon.localOp('fleetDesktop', 'request', [createRequest])
      expect(reply.error).toBeUndefined()
      created = (reply.result as { schedule: Schedule }).schedule
      const replay = await daemon.localOp('fleetDesktop', 'request', [createRequest])
      expect(replay.error).toBeUndefined()
      expect((replay.result as { schedule: Schedule }).schedule.id).toBe(created.id)
      const listed = await daemon.localOp('fleetDesktop', 'request', [{ op: 'schedule.list' }])
      expect((listed.result as { schedules: Schedule[] }).schedules.filter((item) => item.name === `E2E ${suffix}`)).toHaveLength(1)

      let run: ScheduleRun | undefined
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline) {
        const history = await daemon.localOp('fleetDesktop', 'request', [{ op: 'schedule.history', scheduleId: created.id }])
        if (history.error) throw new Error(JSON.stringify(history.error))
        const runs = (history.result as FleetScheduleRunPage).runs
        const current = runs[0]
        if (current && ['succeeded', 'failed', 'stopped', 'skipped', 'unknown'].includes(current.status)) {
          run = current
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      expect(run, 'scheduled once run should reach a terminal status').toBeDefined()
      expect(run).toMatchObject({ scheduleId: created.id, status: 'succeeded', scheduledFor: expectedAt, error: null })
      expect(run!.startedAt).not.toBeNull()
      expect(run!.endedAt).not.toBeNull()
      expect(run!.sessionKey).not.toBeNull()
      expect(run!.runId).not.toBeNull()
      expect(run!.machineId).toBe(localId)

      const authority = daemon.host.orchestrationAuthority!
      const projected = authority.sink.getRun(run!.runId!)
      expect(projected).toMatchObject({ runId: run!.runId, sessionKey: run!.sessionKey, lifecycle: 'settled', provider: 'codex' })
      expect(projected?.settledAt).not.toBeNull()

      const calls = jsonLines(inputsFile)
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({
        providerId: 'codex',
        prompt,
        model: { id: 'smoke-model' },
        effort: 'high'
      })
      expect(typeof calls[0].runId).toBe('string')
      expect(calls[0].runId.length).toBeGreaterThan(0)
      expect(calls[0].cwd).toBe(daemon.workspace)

      const expectedReply = `Visible reply: ${prompt}`
      const expectedText = `${prompt}\n\n${expectedReply}`
      completedSessionKey = run!.sessionKey!
      completedText = expectedText
      const read = await daemon.localOp('fleetDesktop', 'request', [{ op: 'session.read', sessionKey: run!.sessionKey!, view: 'turns', limit: 20 }])
      expect(read.error).toBeUndefined()
      const page = read.result as FleetSessionReadPage
      expect(page.session).toMatchObject({ sessionKey: run!.sessionKey, provider: 'codex', activeRunId: null, status: 'idle' })
      expect(page.items).toHaveLength(1)
      expect(page.items[0]).toMatchObject({ author: 'user', delivery: 'accepted', text: expectedText })
      expect(page.items[0].outcome).toContain('settled')
      // The answer comes from the real assistant projection, not from tool results or hidden spans.
      expect(page.items[0].text).toContain(expectedReply)
      expect(page.items[0].text).not.toContain('sk-ant-')
      expect(page.items[0].text).not.toContain('smoke fixture result')

      const partial = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'session.read', sessionKey: run!.sessionKey!, view: 'turns', limit: 20, maxCharsPerItem: 24
      }])
      expect(partial.error).toBeUndefined()
      const partialItem = (partial.result as FleetSessionReadPage).items[0]!
      expect(partialItem).toMatchObject({ text: expectedText.slice(0, 24), textTruncated: true, nextTextOffset: 24 })
      const resumed = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'session.read', sessionKey: run!.sessionKey!, view: 'turns', itemId: partialItem.itemId,
        textOffset: partialItem.nextTextOffset!, maxCharsPerItem: 2000
      }])
      expect(resumed.error).toBeUndefined()
      const resumedItem = (resumed.result as FleetSessionReadPage).items[0]!
      expect(resumedItem).toMatchObject({ textTruncated: false, nextTextOffset: null })
      expect(resumedItem.text).toBe(expectedText.slice(24))
      expect(partialItem.text + resumedItem.text).toBe(expectedText)

      expect(authority.sink.getTurn(run!.sessionKey!, 1)?.delivery).toBe('accepted')
      expect(authority.sink.listOutbox().filter((row) => row.state === 'pending')).toEqual([])

      // A provider failure is a failed run with an error, never a succeeded receipt.
      await waitForAvailableMachine(daemon, localId)
      const failurePrompt = 'remote provider failure smoke'
      const failedAt = Date.now() + 3_000
      const failReply = await daemon.localOp('fleetDesktop', 'request', [{
        op: 'schedule.create',
        clientRequestId: `fleet-e2e-fail-${suffix}`,
        draft: onceDraft(localId, daemon.workspace, `E2E fail ${suffix}`, failurePrompt, failedAt)
      }])
      expect(failReply.error).toBeUndefined()
      const failedSchedule = (failReply.result as { schedule: Schedule }).schedule
      let failedRun: ScheduleRun | undefined
      const failDeadline = Date.now() + 60_000
      while (Date.now() < failDeadline) {
        const history = await daemon.localOp('fleetDesktop', 'request', [{ op: 'schedule.history', scheduleId: failedSchedule.id }])
        if (history.error) throw new Error(JSON.stringify(history.error))
        const current = (history.result as FleetScheduleRunPage).runs[0]
        if (current && ['succeeded', 'failed', 'stopped', 'skipped', 'unknown'].includes(current.status)) {
          failedRun = current
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      expect(failedRun, 'failing scheduled run should reach a terminal status').toBeDefined()
      expect(failedRun!.status).toBe('failed')
      expect(failedRun!.error).toBeTruthy()
      expect(failedRun!.runId).toBeTruthy()
      expect(failedRun!.sessionKey).toBeTruthy()
      expect(authority.sink.getRun(failedRun!.runId!)?.lifecycle).toBe('failed')
      expect(jsonLines(inputsFile).some((line) => line.prompt === failurePrompt)).toBe(true)
      failedSessionKey = failedRun!.sessionKey!
      failedPrompt = failurePrompt
      const failedRead = await daemon.localOp('fleetDesktop', 'request', [
        { op: 'session.read', sessionKey: failedSessionKey, view: 'turns', limit: 20 }
      ])
      expect(failedRead.error).toBeUndefined()
      const failedPage = failedRead.result as FleetSessionReadPage
      expect(failedPage.items).toHaveLength(1)
      expect(failedPage.items[0]).toMatchObject({ author: 'user' })
      expect(failedPage.items[0].text).toContain(failurePrompt)
      expect(failedPage.items[0].text).not.toContain('Visible reply:')
      expect(failedPage.items[0].outcome).toContain('failed')
    } finally {
      await daemon.dispose()
      if (savedInputs === undefined) delete process.env.SCRY_ELECTRON_SMOKE_INPUTS
      else process.env.SCRY_ELECTRON_SMOKE_INPUTS = savedInputs
    }

    // Restarting a completed once schedule must not redispatch it or lose its real outcome.
    daemon = await startTestDaemon({ root })
    try {
      const history = await daemon.localOp('fleetDesktop', 'request', [{ op: 'schedule.history', scheduleId: created!.id }])
      expect(history.error).toBeUndefined()
      const runs = (history.result as FleetScheduleRunPage).runs
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({ status: 'succeeded' })
      await new Promise((resolve) => setTimeout(resolve, 1_000))
      expect(jsonLines(inputsFile).filter((line) => line.prompt === `native composer complete fleet-e2e-${daemon.host.fleet!.localId.slice(0, 8)}`)).toHaveLength(1)
      const get = await daemon.localOp('fleetDesktop', 'request', [{ op: 'schedule.get', scheduleId: created!.id }])
      expect((get.result as { schedule: Schedule }).schedule.state).toBe('completed')

      // Restart must keep both the prompt and the real assistant answer readable.
      const readAfterRestart = await daemon.localOp('fleetDesktop', 'request', [
        { op: 'session.read', sessionKey: completedSessionKey, view: 'turns', limit: 20 }
      ])
      expect(readAfterRestart.error).toBeUndefined()
      const pageAfterRestart = readAfterRestart.result as FleetSessionReadPage
      expect(pageAfterRestart.items).toHaveLength(1)
      expect(pageAfterRestart.items[0]).toMatchObject({ author: 'user', text: completedText })
      expect(pageAfterRestart.items[0].outcome).toContain('settled')

      const failedAfterRestart = await daemon.localOp('fleetDesktop', 'request', [
        { op: 'session.read', sessionKey: failedSessionKey, view: 'turns', limit: 20 }
      ])
      expect(failedAfterRestart.error).toBeUndefined()
      const failedItemsAfterRestart = (failedAfterRestart.result as FleetSessionReadPage).items
      expect(failedItemsAfterRestart).toHaveLength(1)
      expect(failedItemsAfterRestart[0].text).toContain(failedPrompt)
      expect(failedItemsAfterRestart[0].outcome).toContain('failed')
    } finally {
      await daemon.dispose()
    }
  }, 150_000)
})
