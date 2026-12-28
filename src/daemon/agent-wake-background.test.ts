import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { bindNativeSession } from '../host-runtime/orchestration/native-session-bindings'
import { ConversationStore } from '../main/conversation-store'
import { RunRegistry } from '../main/run-registry'
import { RemoteDispatcher } from '../main/remote/remote-dispatcher'
import { wakeBackgroundSession } from './agent-wake'
import { attachHostProcessOrchestration } from './host-process-dispose'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function sinkWithRuns(runIds: string[] = ['run-answered']) {
  const userData = mkdtempSync(join(tmpdir(), 'scry-bg-wake-'))
  dirs.push(userData)
  const sink = EventSink.open({ userDataDir: userData })
  sink.handle.db.prepare(
    `INSERT INTO orch_p_session (session_key, conversation_id, provider, profile, cwd, title, ts, catalog, rev_seq)
     VALUES ('s-bg', NULL, 'pi', NULL, '/w', 'T', 0, NULL, 0)`
  ).run()
  for (const runId of runIds) {
    sink.handle.db.prepare(
      `INSERT INTO orch_p_run (run_id, session_key, owner_actor, scope, provider, profile, cwd, origin,
         prompt_preview, lifecycle, stop_state, output_seq, intent_seq, body, rev_seq, queue_position, queue_held)
       VALUES (?, 's-bg', 'system', 'system', 'pi', NULL, '/w', 'user', 'ask', 'settled', NULL, NULL, 1, '{}', 3, NULL, 0)`
    ).run(runId)
  }
  return sink
}

const sinkWithRun = () => sinkWithRuns()

describe('wakeBackgroundSession', () => {
  it('submits one agent-origin queued run for the session the task was reported on, and pumps', () => {
    const sink = sinkWithRun()
    let pumped = 0
    const wake = { runId: 'run-answered', taskIds: ['child-1'], reason: 'terminal' as const }
    const first = wakeBackgroundSession(sink, wake, () => { pumped += 1 })
    expect(first.status).toBe('recorded')
    expect(pumped).toBe(1)
    const run = sink.getRun(first.runId!)!
    expect(run).toMatchObject({ sessionKey: 's-bg', origin: 'agent', lifecycle: 'recorded' })
    // The prompt says the result must be checked, not assumed.
    expect(run.promptPreview).toContain('child-1')
    expect(run.promptPreview).toContain('核验')
    // The same report twice is one wake: the command id derives from the answered run, task set and reason.
    expect(wakeBackgroundSession(sink, wake, () => { pumped += 1 }).status).toBe('duplicate')
    expect(pumped).toBe(1)
    sink.close()
  })

  it('keeps the same report from different answered runs distinct while retrying one run stays a duplicate', () => {
    const sink = sinkWithRuns(['run-answered', 'run-later'])
    let pumped = 0
    const wake = { taskIds: ['child-1'], reason: 'terminal' as const }
    const first = wakeBackgroundSession(sink, { ...wake, runId: 'run-answered' }, () => { pumped += 1 })
    const second = wakeBackgroundSession(sink, { ...wake, runId: 'run-later' }, () => { pumped += 1 })
    expect(first.status).toBe('recorded')
    expect(second.status).toBe('recorded')
    expect(second.runId).not.toBe(first.runId)
    expect(sink.getRun(first.runId!)?.parentRunId).toBe('run-answered')
    expect(sink.getRun(second.runId!)?.parentRunId).toBe('run-later')
    expect(wakeBackgroundSession(sink, { ...wake, runId: 'run-answered' }, () => { pumped += 1 }).status).toBe('duplicate')
    expect(wakeBackgroundSession(sink, { ...wake, runId: 'run-later' }, () => { pumped += 1 }).status).toBe('duplicate')
    expect(pumped).toBe(2)
    sink.close()
  })

  it('reports a missing session instead of waking something else', () => {
    const sink = sinkWithRun()
    expect(wakeBackgroundSession(sink, { runId: 'run-gone', taskIds: ['child-1'], reason: 'terminal' }))
      .toEqual({ status: 'unavailable', reason: 'background_wake_without_session' })
    sink.close()
  })
})

const SAFE_CODEX_CONFIG = '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n'
const UNSAFE_CODEX_CONFIG = `${SAFE_CODEX_CONFIG}[mcp_servers.review.env]\nNODE_OPTIONS = "--require=/nonexistent/wake-trust.js"\n`

async function hostAuthorityFor(root: string, pumpDispatcher?: () => void, sharedStore?: ConversationStore) {
  const userDataDir = join(root, 'userData')
  mkdirSync(userDataDir, { recursive: true })
  const authority = await attachHostProcessOrchestration({
    options: {
      userDataDir,
      daemonStateDirectory: join(userDataDir, 'daemon'),
      appPath: process.cwd(),
      resourcesPath: join(process.cwd(), 'resources'),
      appVersion: 'test',
      isPackaged: false
    },
    conversationStore: () => sharedStore ?? new ConversationStore(userDataDir),
    runs: new RunRegistry(),
    requestRunStop: () => false,
    attentionSnapshot: () => ({ revision: 0, unreadSessionKeys: [] }),
    log: () => undefined,
    ...(pumpDispatcher ? { pumpDispatcher } : {})
  })
  return { authority, userDataDir }
}

function seedAnsweredRun(sink: EventSink, runId: string, provider: string, cwd: string): void {
  bindNativeSession(sink, { sessionId: 'native-bg', provider, profile: null, cwd }, 's-bg')
  sink.handle.db.prepare(
    `INSERT INTO orch_p_session (session_key, conversation_id, provider, profile, cwd, title, ts, catalog, rev_seq)
     VALUES ('s-bg', NULL, ?, NULL, ?, 'T', 0, NULL, 0)`
  ).run(provider, cwd)
  sink.handle.db.prepare(
    `INSERT INTO orch_p_run (run_id, session_key, owner_actor, scope, provider, profile, cwd, origin,
       prompt_preview, lifecycle, stop_state, output_seq, intent_seq, body, rev_seq, queue_position, queue_held)
     VALUES (?, 's-bg', 'system', 'system', ?, NULL, ?, 'user', 'ask', 'settled', NULL, NULL, 1, '{}', 3, NULL, 0)`
  ).run(runId, provider, cwd)
}

function trustWorkspace(root: string, config: string): { cwd: string; configPath: string } {
  const workspace = join(root, 'workspace')
  mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
  const configPath = join(workspace, '.codex', 'config.toml')
  writeFileSync(configPath, config)
  return { cwd: realpathSync(workspace), configPath }
}

function backgroundWakeRunId(sink: EventSink): string {
  const runId = sink.handle.db
    .prepare("SELECT run_id FROM orch_p_run WHERE intent_command_id LIKE 'agent-wake:background:%'")
    .pluck().get()
  if (typeof runId !== 'string') throw new Error('background wake run was not recorded')
  return runId
}

function wakeDetail(sink: EventSink, runId: string): string {
  const row = sink.handle.db
    .prepare("SELECT payload FROM orch_outbox WHERE run_id = ? AND kind = 'provider.run.start'")
    .get(runId) as { payload: string } | undefined
  const payload = JSON.parse(row?.payload ?? '{}') as { body?: { inline?: string } }
  return payload.body?.inline ?? ''
}

function beforeDispatchWake(authority: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'], runId: string) {
  return authority.hooks.beforeDispatch({
    runId,
    detail: wakeDetail(authority.sink, runId),
    grantScope: 'local',
    isPeerAuthorized: () => true,
    authorizeWorkspace: (cwd) => cwd,
    isProviderAuthenticating: () => false
  })
}

function isolatedHome(root: string): () => void {
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const previous = { home: process.env.HOME, codexHome: process.env.CODEX_HOME }
  process.env.HOME = home
  process.env.CODEX_HOME = join(home, '.codex')
  return () => {
    if (previous.home === undefined) delete process.env.HOME
    else process.env.HOME = previous.home
    if (previous.codexHome === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous.codexHome
  }
}

describe('background wake trust baseline', () => {
  it('proves the answered run authorization before pumping so an unchanged trust-gated wake dispatches', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-trust-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let authority: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let armed = false
    let pumpCalls = 0
    let preparedBeforePump = false
    let gateResult: ReturnType<typeof beforeDispatchWake> | undefined
    let prepareSpy: MockInstance<Awaited<ReturnType<typeof hostAuthorityFor>>['authority']['prepareTrustGate']> | undefined
    try {
      const store = new ConversationStore(join(root, 'userData'))
      let resolveWriteback!: () => void
      const writebackConverged = new Promise<void>((resolve) => { resolveWriteback = resolve })
      store.setTurnSettledObserver((info) => {
        if (info.runId === 'run-answered') resolveWriteback()
      })
      const opened = await hostAuthorityFor(root, () => {
        if (!armed || !authority) return
        pumpCalls += 1
        preparedBeforePump = (prepareSpy?.mock.calls.length ?? 0) > 0
        gateResult = beforeDispatchWake(authority, backgroundWakeRunId(authority.sink))
      }, store)
      authority = opened.authority
      armed = true
      seedAnsweredRun(authority.sink, 'run-answered', 'codex', cwd)
      const conversation = await store.create(cwd)
      await store.begin(conversation.id, {
        runId: 'run-answered',
        commandId: 'intent-run-answered',
        payloadHash: 'a'.repeat(64),
        expectedRevision: conversation.revision,
        target: { providerId: 'codex', continuationKey: 'codex:default' },
        items: [],
        selectedItems: []
      })
      authority.prepareTrustGate('run-answered', 'codex', cwd)
      // The answered run has settled; its authorization baseline must still prove the wake.
      authority.hooks.onRunTerminal('run-answered', 'settled')
      // Wait for the real terminal writeback to persist its verdict on the pending turn before close.
      await writebackConverged
      const writtenBack = await store.required(conversation.id)
      const turn = writtenBack.turns.find((candidate) => candidate.runId === 'run-answered')
      expect(turn).toBeDefined()
      expect(turn).toMatchObject({
        origin: 'dispatch',
        runId: 'run-answered',
        delivery: { status: 'unknown', reason: 'native_session_id_unavailable' }
      })
      prepareSpy = vi.spyOn(authority, 'prepareTrustGate')

      authority.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      const wakeRunId = backgroundWakeRunId(authority.sink)
      expect(pumpCalls).toBe(1)
      expect(preparedBeforePump).toBe(true)
      expect(gateResult).toMatchObject({ ok: true })
      expect(prepareSpy).toHaveBeenCalledWith(wakeRunId, 'codex', cwd, { authorizationRunId: 'run-answered' })
      const source = JSON.parse(authority.sink.getMeta('mcp-trust-baseline:run-answered') ?? 'null') as unknown
      const copied = JSON.parse(authority.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`) ?? 'null') as unknown
      expect(copied).toEqual(source)
      const events = authority.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.failed')).toBe(false)
    } finally {
      await authority?.close()
      restoreHome()
    }
  })

  it('keeps a proved wake dispatchable across restart when config is unchanged', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-restart-ok-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let first: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let restarted: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    try {
      first = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(first.sink, 'run-answered', 'codex', cwd)
      first.prepareTrustGate('run-answered', 'codex', cwd)
      await first.close()
      first = undefined

      restarted = (await hostAuthorityFor(root)).authority
      restarted.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      const wakeRunId = backgroundWakeRunId(restarted.sink)
      const check = beforeDispatchWake(restarted, wakeRunId)
      expect(check).toMatchObject({ ok: true })
    } finally {
      await first?.close()
      await restarted?.close()
      restoreHome()
    }
  })

  it('repairs the wake baseline on a retried duplicate report after a crash between submit and baseline copy', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-crash-baseline-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let first: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let restarted: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    try {
      first = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(first.sink, 'run-answered', 'codex', cwd)
      first.prepareTrustGate('run-answered', 'codex', cwd)
      const source = first.sink.getMeta('mcp-trust-baseline:run-answered')
      // The accepted wake committed, then the process died before the post-commit baseline copy.
      const crashWindow = wakeBackgroundSession(first.sink, {
        runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal'
      }, undefined, Date.now())
      expect(crashWindow.status).toBe('recorded')
      const wakeRunId = crashWindow.runId!
      expect(first.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`)).toBeUndefined()
      await first.close()
      first = undefined

      restarted = (await hostAuthorityFor(root)).authority
      restarted.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      expect(restarted.sink.getRun(wakeRunId)?.lifecycle).toBe('recorded')
      expect(restarted.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`)).toBe(source)
      const check = beforeDispatchWake(restarted, wakeRunId)
      expect(check).toMatchObject({ ok: true })
    } finally {
      await first?.close()
      await restarted?.close()
      restoreHome()
    }
  })

  it('F4: leaves the copied baseline committed with the wake so a restart dispatches the pending task without a duplicate report', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-f4-crash-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let first: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let restarted: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let dispatcher: RemoteDispatcher | undefined
    try {
      first = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(first.sink, 'run-answered', 'codex', cwd)
      first.prepareTrustGate('run-answered', 'codex', cwd)
      const source = first.sink.getMeta('mcp-trust-baseline:run-answered')
      const realExecute = first.sink.execute.bind(first.sink)
      const executeSpy = vi.spyOn(first.sink, 'execute').mockImplementation((command, txExtras) => {
        const decision = realExecute(command, txExtras)
        if (command.type === 'run.submit' && decision.kind === 'accepted') {
          throw new Error('simulated_process_death_after_submit_commit')
        }
        return decision
      })
      try {
        expect(() => first!.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' }))
          .toThrow('simulated_process_death_after_submit_commit')
      } finally {
        executeSpy.mockRestore()
      }
      const wakeRunId = backgroundWakeRunId(first.sink)
      expect(first.sink.getRun(wakeRunId)?.lifecycle).toBe('recorded')
      expect(first.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`)).toBe(source)
      const outboxBefore = first.sink.handle.db
        .prepare("SELECT state FROM orch_outbox WHERE kind = 'provider.run.start' AND run_id = ?")
        .get(wakeRunId) as { state: string } | undefined
      expect(outboxBefore?.state).toBe('pending')
      await first.close()
      first = undefined

      restarted = (await hostAuthorityFor(root)).authority
      const executed: string[] = []
      const ledger = {
        runState: () => 'recorded',
        markDispatched: () => undefined,
        markFailed: () => undefined,
        markSettled: () => undefined,
        markCancelled: () => undefined,
        markProgress: () => undefined
      } as never
      dispatcher = new RemoteDispatcher({
        ledger,
        outbox: restarted.hooks.outbox(),
        beforeDispatch: (runId, detail) => restarted!.hooks.beforeDispatch({
          runId,
          detail,
          grantScope: 'local',
          isPeerAuthorized: () => true,
          authorizeWorkspace: (value) => value,
          isProviderAuthenticating: () => false
        }),
        executor: {
          execute: (input) => {
            executed.push(input.runId)
            input.accepted()
            return Promise.resolve()
          }
        }
      })
      expect(dispatcher.pump()).toContain(wakeRunId)
      await dispatcher.idle()
      expect(executed).toEqual([wakeRunId])
      const outboxAfter = restarted.sink.handle.db
        .prepare("SELECT state FROM orch_outbox WHERE kind = 'provider.run.start' AND run_id = ?")
        .get(wakeRunId) as { state: string } | undefined
      expect(outboxAfter?.state).toBe('done')
      const events = restarted.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.failed')).toBe(false)
    } finally {
      dispatcher?.dispose()
      await first?.close()
      await restarted?.close()
      restoreHome()
    }
  })

  it('F4: releases the pre-copied baseline when the wake submit is rejected so a retry cannot revive it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-f4-rejected-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let authority: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let rejectSubmit: MockInstance<EventSink['execute']> | undefined
    try {
      authority = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(authority.sink, 'run-answered', 'codex', cwd)
      authority.prepareTrustGate('run-answered', 'codex', cwd)
      const source = authority.sink.getMeta('mcp-trust-baseline:run-answered')
      const realExecute = authority.sink.execute.bind(authority.sink)
      rejectSubmit = vi.spyOn(authority.sink, 'execute').mockImplementation((command, txExtras) => {
        if (command.type === 'run.submit') {
          return { kind: 'rejected', reason: 'session_deleted_during_prepare', sticky: false, writeReceipt: false }
        }
        return realExecute(command, txExtras)
      })
      const wake = { runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' as const }
      const refused = wakeBackgroundSession(authority.sink, wake, undefined, Date.now(), authority.prepareTrustGate)
      expect(refused).toEqual({ status: 'unavailable', reason: 'session_deleted_during_prepare' })
      const rows = authority.sink.handle.db
        .prepare("SELECT key FROM orch_meta WHERE key LIKE 'mcp-trust-baseline:%'")
        .all() as Array<{ key: string }>
      expect(rows.map((row) => row.key)).toEqual(['mcp-trust-baseline:run-answered'])
      rejectSubmit.mockRestore()
      rejectSubmit = undefined

      const retried = wakeBackgroundSession(authority.sink, wake, undefined, Date.now(), authority.prepareTrustGate)
      expect(retried.status).toBe('recorded')
      expect(authority.sink.getMeta(`mcp-trust-baseline:${retried.runId}`)).toBe(source)
      expect(beforeDispatchWake(authority, retried.runId!)).toEqual({ ok: true })
    } finally {
      rejectSubmit?.mockRestore()
      await authority?.close()
      restoreHome()
    }
  })

  it.each(['missing', 'corrupt', 'drifted'] as const)('F4: after restart direct pending dispatch fails closed when the answered baseline is %s', async (state) => {
    const root = mkdtempSync(join(tmpdir(), `scry-bg-wake-f4-${state}-`))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd, configPath } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let first: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let restarted: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let dispatcher: RemoteDispatcher | undefined
    let executeSpy: MockInstance<EventSink['execute']> | undefined
    try {
      first = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(first.sink, 'run-answered', 'codex', cwd)
      const sourceKey = 'mcp-trust-baseline:run-answered'
      if (state === 'corrupt') {
        first.sink.handle.db.prepare('INSERT INTO orch_meta (key, value) VALUES (?, ?)').run(sourceKey, '{not-json')
      }
      if (state === 'drifted') {
        first.prepareTrustGate('run-answered', 'codex', cwd)
        writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-after-authorization"]\n')
      }
      const realExecute = first.sink.execute.bind(first.sink)
      executeSpy = vi.spyOn(first.sink, 'execute').mockImplementation((command, txExtras) => {
        const decision = realExecute(command, txExtras)
        if (command.type === 'run.submit' && decision.kind === 'accepted') {
          throw new Error('simulated_process_death_after_submit_commit')
        }
        return decision
      })
      expect(() => wakeBackgroundSession(first!.sink, {
        runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal'
      }, undefined, Date.now(), first!.prepareTrustGate)).toThrow('simulated_process_death_after_submit_commit')
      executeSpy.mockRestore()
      executeSpy = undefined
      const wakeRunId = backgroundWakeRunId(first.sink)
      const stored = JSON.parse(first.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`) ?? 'null') as { available?: unknown } | null
      expect(stored?.available).toBe(state === 'drifted')
      await first.close()
      first = undefined

      restarted = (await hostAuthorityFor(root)).authority
      const executed: string[] = []
      const ledger = {
        runState: () => 'recorded',
        markDispatched: () => undefined,
        markFailed: () => undefined,
        markSettled: () => undefined,
        markCancelled: () => undefined,
        markProgress: () => undefined
      } as never
      dispatcher = new RemoteDispatcher({
        ledger,
        outbox: restarted.hooks.outbox(),
        beforeDispatch: (runId, detail) => restarted!.hooks.beforeDispatch({
          runId,
          detail,
          grantScope: 'local',
          isPeerAuthorized: () => true,
          authorizeWorkspace: (value) => value,
          isProviderAuthenticating: () => false
        }),
        executor: {
          execute: (input) => {
            executed.push(input.runId)
            input.accepted()
            return Promise.resolve()
          }
        }
      })
      expect(dispatcher.pump()).toEqual([])
      await dispatcher.idle()
      expect(executed).toEqual([])
      const outbox = restarted.sink.handle.db
        .prepare("SELECT state FROM orch_outbox WHERE kind = 'provider.run.start' AND run_id = ?")
        .get(wakeRunId) as { state: string } | undefined
      expect(outbox?.state).toBe('failed')
      const events = restarted.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
      expect(events.find((event) => event.type === 'run.failed')?.payload?.reason).toBe('trust_gate_rejected')
    } finally {
      executeSpy?.mockRestore()
      dispatcher?.dispose()
      await first?.close()
      await restarted?.close()
      restoreHome()
    }
  })

  it.each(['missing', 'corrupt'] as const)('fails closed when a retried duplicate wake has no baseline and the answered baseline is %s', async (state) => {
    const root = mkdtempSync(join(tmpdir(), `scry-bg-wake-crash-${state}-`))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let first: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let restarted: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    try {
      first = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(first.sink, 'run-answered', 'codex', cwd)
      first.prepareTrustGate('run-answered', 'codex', cwd)
      const crashWindow = wakeBackgroundSession(first.sink, {
        runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal'
      }, undefined, Date.now())
      expect(crashWindow.status).toBe('recorded')
      const wakeRunId = crashWindow.runId!
      const key = 'mcp-trust-baseline:run-answered'
      if (state === 'missing') first.sink.handle.db.prepare('DELETE FROM orch_meta WHERE key = ?').run(key)
      else first.sink.handle.db.prepare('UPDATE orch_meta SET value = ? WHERE key = ?').run('{not-json', key)
      await first.close()
      first = undefined

      restarted = (await hostAuthorityFor(root)).authority
      restarted.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      const stored = JSON.parse(restarted.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`) ?? 'null') as { available?: unknown } | null
      expect(stored?.available).toBe(false)
      const check = beforeDispatchWake(restarted, wakeRunId)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('信任基线')
      const events = restarted.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
    } finally {
      await first?.close()
      await restarted?.close()
      restoreHome()
    }
  })

  it('keeps the baseline across restart without re-signing a drifted config', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-restart-'))
    const restoreHome = isolatedHome(root)
    dirs.push(root)
    const { cwd, configPath } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let first: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let restarted: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    try {
      first = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(first.sink, 'run-answered', 'codex', cwd)
      first.prepareTrustGate('run-answered', 'codex', cwd)
      first.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      const wakeRunId = backgroundWakeRunId(first.sink)
      const authorized = first.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`)
      expect(JSON.parse(authorized ?? 'null')).toMatchObject({ available: true })
      await first.close()
      first = undefined

      writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-after-restart"]\n')
      restarted = (await hostAuthorityFor(root)).authority
      const prepareSpy = vi.spyOn(restarted, 'prepareTrustGate')
      restarted.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      expect(prepareSpy).toHaveBeenCalledWith(wakeRunId, 'codex', cwd, { authorizationRunId: 'run-answered' })
      expect(restarted.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`)).toBe(authorized)
      const check = beforeDispatchWake(restarted, wakeRunId)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('授权后发生变化')
      const events = restarted.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
    } finally {
      await first?.close()
      await restarted?.close()
      restoreHome()
    }
  })

  it('does not re-sign on a repeated report and rejects drift after authorization', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-drift-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd, configPath } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let authority: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    try {
      authority = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(authority.sink, 'run-answered', 'codex', cwd)
      authority.prepareTrustGate('run-answered', 'codex', cwd)
      const prepareSpy = vi.spyOn(authority, 'prepareTrustGate')
      authority.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      const wakeRunId = backgroundWakeRunId(authority.sink)
      const wakeBaseline = authority.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`)
      expect(wakeBaseline).toBe(authority.sink.getMeta('mcp-trust-baseline:run-answered'))
      expect(prepareSpy).toHaveBeenCalledTimes(1)
      expect(prepareSpy).toHaveBeenCalledWith(wakeRunId, 'codex', cwd, { authorizationRunId: 'run-answered' })

      writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-before-dispatch"]\n')
      authority.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      expect(prepareSpy).toHaveBeenCalledTimes(2)
      expect(prepareSpy).toHaveBeenLastCalledWith(wakeRunId, 'codex', cwd, { authorizationRunId: 'run-answered' })
      expect(authority.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`)).toBe(wakeBaseline)
      const check = beforeDispatchWake(authority, wakeRunId)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('授权后发生变化')
      const events = authority.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
    } finally {
      await authority?.close()
      restoreHome()
    }
  })

  it('rejects drift between the answered run authorization and wake submission without minting a fresh baseline', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-pre-drift-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd, configPath } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let authority: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    try {
      authority = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(authority.sink, 'run-answered', 'codex', cwd)
      authority.prepareTrustGate('run-answered', 'codex', cwd)
      const source = authority.sink.getMeta('mcp-trust-baseline:run-answered')
      writeFileSync(configPath, UNSAFE_CODEX_CONFIG)

      authority.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      const wakeRunId = backgroundWakeRunId(authority.sink)
      expect(authority.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`)).toBe(source)
      const check = beforeDispatchWake(authority, wakeRunId)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toMatch(/MCP 配置无法安全执行|授权后发生变化/)
      const events = authority.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
    } finally {
      await authority?.close()
      restoreHome()
    }
  })

  it('fails closed when the answered run has no authorization baseline and never signs one for the wake', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-no-auth-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let authority: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    try {
      authority = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(authority.sink, 'run-answered', 'codex', cwd)
      authority.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      const wakeRunId = backgroundWakeRunId(authority.sink)
      const stored = JSON.parse(authority.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`) ?? 'null') as { available?: unknown } | null
      expect(stored?.available).toBe(false)
      const check = beforeDispatchWake(authority, wakeRunId)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('无法证明授权时的 MCP 信任基线')
      const events = authority.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
    } finally {
      await authority?.close()
      restoreHome()
    }
  })

  it.each(['missing', 'corrupt'] as const)('fails closed after restart when the answered baseline is %s and never signs one for the wake', async (state) => {
    const root = mkdtempSync(join(tmpdir(), `scry-bg-wake-restart-${state}-`))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let first: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let restarted: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    try {
      first = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(first.sink, 'run-answered', 'codex', cwd)
      first.prepareTrustGate('run-answered', 'codex', cwd)
      const key = 'mcp-trust-baseline:run-answered'
      if (state === 'missing') first.sink.handle.db.prepare('DELETE FROM orch_meta WHERE key = ?').run(key)
      else first.sink.handle.db.prepare('UPDATE orch_meta SET value = ? WHERE key = ?').run('{not-json', key)
      await first.close()
      first = undefined

      restarted = (await hostAuthorityFor(root)).authority
      restarted.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      const wakeRunId = backgroundWakeRunId(restarted.sink)
      const stored = JSON.parse(restarted.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`) ?? 'null') as { available?: unknown } | null
      expect(stored?.available).toBe(false)
      const check = beforeDispatchWake(restarted, wakeRunId)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('信任基线')
      const events = restarted.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
    } finally {
      await first?.close()
      await restarted?.close()
      restoreHome()
    }
  })

  it('records an unsafe authorization baseline as unavailable and still rejects dispatch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-unsafe-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd } = trustWorkspace(root, UNSAFE_CODEX_CONFIG)
    let authority: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    try {
      authority = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(authority.sink, 'run-answered', 'codex', cwd)
      authority.prepareTrustGate('run-answered', 'codex', cwd)
      authority.hooks.wakeBackground!({ runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal' })
      const wakeRunId = backgroundWakeRunId(authority.sink)
      const check = beforeDispatchWake(authority, wakeRunId)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toMatch(/MCP 配置无法安全执行|授权时无法获取/)
      const events = authority.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
    } finally {
      await authority?.close()
      restoreHome()
    }
  })

  it('keeps a background wake baseline process-local when the answered baseline is process-local', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-local-source-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let first: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let restarted: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    try {
      first = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(first.sink, 'run-answered', 'codex', cwd)
      first.prepareTrustGate('run-answered', 'codex', cwd, { persist: false })
      expect(first.sink.getMeta('mcp-trust-baseline:run-answered')).toBeUndefined()
      const wake = wakeBackgroundSession(first.sink, {
        runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal'
      }, undefined, Date.now(), first.prepareTrustGate)
      expect(wake.status).toBe('recorded')
      const wakeRunId = wake.runId!
      expect(first.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`)).toBeUndefined()
      await first.close()
      first = undefined

      restarted = (await hostAuthorityFor(root)).authority
      const check = beforeDispatchWake(restarted, wakeRunId)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('信任基线')
      const events = restarted.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
    } finally {
      await first?.close()
      await restarted?.close()
      restoreHome()
    }
  })

  it('recovers a transiently unpersisted wake baseline on restart without a duplicate report and never signs drifted config', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-persist-fail-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd, configPath } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let first: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let restarted: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let prepareSpy: { mockRestore: () => void } | undefined
    try {
      first = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(first.sink, 'run-answered', 'codex', cwd)
      first.prepareTrustGate('run-answered', 'codex', cwd)
      const source = first.sink.getMeta('mcp-trust-baseline:run-answered')
      const db = first.sink.handle.db
      const realPrepare = db.prepare.bind(db)
      prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
        if (sql.includes('INSERT OR IGNORE INTO orch_meta')) throw new Error('sqlite_busy')
        return realPrepare(sql)
      }) as typeof db.prepare)
      const wake = wakeBackgroundSession(first.sink, {
        runId: 'run-answered', taskIds: ['bg-1'], reason: 'terminal'
      }, undefined, Date.now(), first.prepareTrustGate)
      prepareSpy.mockRestore()
      prepareSpy = undefined
      expect(wake.status).toBe('recorded')
      const wakeRunId = wake.runId!
      expect(first.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`)).toBeUndefined()
      await first.close()
      first = undefined

      writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2-after-storage-recovery"]\n')
      restarted = (await hostAuthorityFor(root)).authority
      expect(restarted.sink.getMeta(`mcp-trust-baseline:${wakeRunId}`)).toBe(source)
      const check = beforeDispatchWake(restarted, wakeRunId)
      expect(check).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      if (!check.ok && check.action === 'fail') expect(check.detail).toContain('授权后发生变化')
      const events = restarted.sink.listEvents().filter((event) => event.runId === wakeRunId)
      expect(events.some((event) => event.type === 'run.dispatched')).toBe(false)
    } finally {
      prepareSpy?.mockRestore()
      await first?.close()
      await restarted?.close()
      restoreHome()
    }
  })

  it('prunes a pre-submit copied baseline whose wake run was never committed on startup', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-bg-wake-orphan-baseline-'))
    dirs.push(root)
    const restoreHome = isolatedHome(root)
    const { cwd } = trustWorkspace(root, SAFE_CODEX_CONFIG)
    let first: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    let restarted: Awaited<ReturnType<typeof hostAuthorityFor>>['authority'] | undefined
    try {
      first = (await hostAuthorityFor(root)).authority
      seedAnsweredRun(first.sink, 'run-answered', 'codex', cwd)
      first.prepareTrustGate('run-answered', 'codex', cwd)
      const source = first.sink.getMeta('mcp-trust-baseline:run-answered')
      first.sink.handle.db
        .prepare('INSERT INTO orch_meta (key, value) VALUES (?, ?)')
        .run('mcp-trust-baseline:orphan-wake', source!)
      await first.close()
      first = undefined

      restarted = (await hostAuthorityFor(root)).authority
      expect(restarted.sink.getMeta('mcp-trust-baseline:orphan-wake')).toBeUndefined()
      expect(restarted.sink.getMeta('mcp-trust-baseline:run-answered')).toBe(source)
    } finally {
      await first?.close()
      await restarted?.close()
      restoreHome()
    }
  })
})
