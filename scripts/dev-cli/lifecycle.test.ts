import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { appCrash, appList, appLogs, appRemove, appRestart, appStart, appStatus, appStop, removeStagedAuth, stageProviderHome } from './app.mjs'
import * as daemon from './daemon.mjs'
import { daemonCall, daemonCrash, daemonRestart, daemonStart, daemonStatus, daemonStop, daemonSubscribe, identityState, processIdentity } from './daemon.mjs'
import { dbQuery } from './db.mjs'
import { runDoctor } from './doctor.mjs'
import { faultArm, faultClear, faultRelease, faultStatus } from './fault.mjs'
import { cdpDeadline, connectCdp, readObserverLogs, rendererEvaluator, waitForTarget } from './observer.mjs'
import * as observer from './observer.mjs'
import { offlineLifecycle } from './offline.mjs'
import { captureProcessIdentity, createInstanceLayout, listInstances, loadInstance, registryDir, removeInstanceRecord, saveInstance } from './registry.mjs'
import * as runtime from './runtime-env.mjs'
import { useRuntimeFixture } from './runtime-fixture'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const namePrefix = `lifecycle-${process.pid}-`
const owned = () => listInstances(repoRoot).filter(entry => entry.alias?.startsWith(namePrefix))
const trackedRoots = new Set<string>()

function track(root: string) {
  trackedRoots.add(root)
  return root
}

afterEach(async () => {
  vi.unstubAllEnvs()
  try {
    for (const record of owned()) {
      if (typeof record.root === 'string') track(record.root)
      const target = { repoRoot, id: record.id }
      const result = await (record.kind === 'app' ? appStop(target) : daemonStop(target))
      expect(result).toMatchObject({ state: 'destroyed' })
    }
    for (const root of trackedRoots) {
      expect(existsSync(root)).toBe(false)
      expect(processIdentity.processesWithEnv('SCRY_DEV_INSTANCE_ROOT', root)).toMatchObject({ status: 'available', rows: [] })
      expect(processIdentity.processesWithEnv('SCRY_DAEMON_STATE_DIR', join(root, 'ud/daemon'))).toMatchObject({ status: 'available', rows: [] })
    }
    expect(owned()).toEqual([])
  } finally { trackedRoots.clear() }
}, 30_000)

async function evaluateAt(port: number) {
  const { page } = await waitForTarget(port, undefined, 5_000)
  const cdp = connectCdp(page.webSocketDebuggerUrl)
  const evaluate = rendererEvaluator(cdp)
  return { cdp, evaluate: (expression: string) => cdpDeadline(evaluate(expression), 7_000) }
}

describe('owned development instances', () => {
  useRuntimeFixture(repoRoot)

  it.each(['app', 'daemon'] as const)('refuses %s restart if a recovering daemon appears during runtime preparation', async kind => {
    const root = mkdtempSync('/tmp/scry-dev-restart-test-')
    const layout = createInstanceLayout({ repoRoot: root, kind, homeMode: 'empty' })
    const registered = saveInstance(root, { ...layout, config: {}, state: 'daemon-recovering' })
    const target = { repoRoot: root, id: layout.id }
    let child: ReturnType<typeof spawn> | undefined
    let closed: Promise<unknown> | undefined
    const prepare = vi.spyOn(runtime, 'prepareElectronRuntimeRoot').mockImplementationOnce(async () => {
      child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        env: { ...process.env, SCRY_DAEMON_STATE_DIR: layout.daemonStateDir }, stdio: 'ignore'
      })
      closed = once(child, 'close')
      await once(child, 'spawn')
      return { runtimeRoot: root, buildId: 'fixture', appVersion: 'fixture' } as Awaited<ReturnType<typeof runtime.prepareElectronRuntimeRoot>>
    })
    try {
      await expect((kind === 'app' ? appRestart : daemonRestart)(target)).rejects.toMatchObject({ code: 'active_runs_unverified', exitCode: 5 })
      expect(prepare).toHaveBeenCalledOnce()
      expect(identityState(captureProcessIdentity(child!.pid!)!)).toBe('alive')
      expect(loadInstance(root, layout.id)).toEqual(registered)
    } finally {
      prepare.mockRestore()
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
      await (kind === 'app' ? appStop : daemonStop)(target)
      rmSync(registryDir(root), { recursive: true, force: true })
      rmSync(root, { recursive: true, force: true })
    }
  })
  it.each([false, true])('starts, speaks mTLS, follows, restarts and stops a daemon (supervised=%s)', async supervised => {
    const started = await daemonStart({ repoRoot, name: `${namePrefix}daemon`, provider: 'smoke', smokeSet: 'default', supervised })
    const root = track(started.root)
    const target = { repoRoot, id: started.id }
    expect(started.state).toBe('ready')
    expect(started.daemon?.identityKey).toBeTruthy()
    expect(Boolean(started.supervisor?.identityKey)).toBe(supervised)
    expect(await daemonStatus(target)).toMatchObject({ holder: 'verified', daemonInfo: { op: 'daemonInfo', build: started.buildId, version: started.appVersion, protocol: 3 } })
    expect(await daemonCall({ ...target, op: 'ping', payload: 'absent' })).not.toHaveProperty('error')
    expect(await daemonCall({ ...target, op: 'conversation', method: 'list', args: [started.workspace] })).toMatchObject({ result: [] })
    const providers = await daemonCall({ ...target, request: { op: 'providers', detail: 'metadata' } })
    expect(providers.providers).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'codex', label: 'codex Smoke Fixture' })]))
    const snapshot = await daemonSubscribe({ ...target, views: 'sessions,activeRuns' })
    expect(snapshot).toMatchObject({ mode: 'snapshot', snapshot: { activeRuns: { rows: [] } }, reset: false })
    expect(await daemonSubscribe({ ...target, views: 'sessions,activeRuns', cursor: snapshot.cursor, waitMs: 20 })).toMatchObject({ mode: 'idle' })
    const cursor = JSON.parse(Buffer.from(snapshot.cursor, 'base64url').toString('utf8'))
    expect(await daemonSubscribe({ ...target, views: 'sessions,activeRuns', cursor: { ...cursor, logId: 'stale-log' } })).toMatchObject({ reset: true, mode: 'snapshot' })
    const controller = new AbortController()
    const frames: unknown[] = []
    await daemonSubscribe({ ...target, follow: true, waitMs: 30, signal: controller.signal, onFrame: frame => {
      frames.push(frame)
      if (frames.length === 2) controller.abort()
    } })
    expect(frames).toMatchObject([{ mode: 'snapshot' }, { mode: 'idle' }])
    await expect(daemonSubscribe({ ...target, cursor: { seq: 0 } as never })).rejects.toMatchObject({ code: 'invalid_subscribe_cursor' })
    const cred = readFileSync(join(root, 'cli-cred.json'), 'utf8')
    const crash = daemonCrash(target)
    expect(crash.state).toBe('daemon-recovering')
    expect(existsSync(root)).toBe(true)
    if (supervised) await vi.waitFor(async () => {
      expect((await daemonStatus(target)).daemon?.identityKey).toBeTruthy()
      expect((await daemonStatus(target)).daemon?.identityKey).not.toBe(started.daemon?.identityKey)
    }, { timeout: 12_000 })
    const restarted = await daemonRestart(target)
    expect(restarted).toMatchObject({ state: 'ready', root, userDataDir: started.userDataDir, workspace: started.workspace })
    expect(readFileSync(join(root, 'cli-cred.json'), 'utf8') === cred).toBe(true)
    expect(await daemonCall({ ...target, op: 'daemonInfo' })).toMatchObject({ build: started.buildId })
    await expect(daemonStop(target)).resolves.toMatchObject({ state: 'destroyed', cleanup: { status: 'stopped', remainingPids: [] } })
    expect(identityState(started.daemon!)).toBe('dead')
  }, 100_000)

  it('requires an instance ID for the documented App cleanup path', async () => {
    for (const guide of ['.agents/skills/verify-scry/SKILL.md', 'docs/agent/acceptance-and-handoff.md']) {
      const commands = [...readFileSync(join(repoRoot, guide), 'utf8').matchAll(/`\.\/bin\/scry-dev app stop([^`]*)`/g)]
      expect(commands.map(match => match[1])).toEqual([' <id>'])
    }
    await expect(appStop({ repoRoot })).rejects.toMatchObject({ code: 'instance_required' })
  })

  it('does not publish a ready App if the daemon status lost its holder before verification', async () => {
    const status = vi.spyOn(daemon, 'daemonStatus').mockImplementationOnce(async target => {
      const registered = appStatus(target)
      track(registered.root)
      expect(registered.state).toBe('starting')
      expect(registered.liveness).toMatchObject({ app: 'alive', daemon: 'alive', supervisor: 'alive' })
      return { id: target.id, state: 'starting', holder: 'no-lock', daemon: undefined, supervisor: undefined }
    })
    try {
      await expect(appStart({ repoRoot, name: `${namePrefix}unverified`, provider: 'smoke', noObserver: true }))
        .rejects.toMatchObject({ code: 'daemon_holder_unverified' })
      expect(status).toHaveBeenCalledOnce()
      expect(owned()).toEqual([])
    } finally { status.mockRestore() }
  }, 100_000)

  it('leaves a live instance running when its offline snapshot is missing', async () => {
    const start = await appStart({ repoRoot, name: `${namePrefix}missing-runtime`, provider: 'smoke', noObserver: true })
    track(start.root)
    const target = { repoRoot, id: start.id }
    const broken = saveInstance(repoRoot, { ...loadInstance(repoRoot, start.id), runtimeRoot: `${start.runtimeRoot}-missing` })
    await expect(dbQuery({ ...target, sql: 'SELECT 1', offline: true, lifecycleHooks: offlineLifecycle }))
      .rejects.toMatchObject({ code: 'runtime_snapshot_missing' })
    expect(loadInstance(repoRoot, start.id)).toEqual(broken)
    expect(appStatus(target)).toMatchObject({ state: 'ready', app: { identityKey: start.app.identityKey },
      daemon: { identityKey: start.daemon?.identityKey }, liveness: { app: 'alive', daemon: 'alive' } })
  }, 100_000)

  it('keeps the same isolated App state across a crash and cold restart, and observes a renderer reload', async () => {
    const start = await appStart({ repoRoot, name: `${namePrefix}app`, provider: 'smoke', smokeSet: 'default', faultHarness: true })
    track(start.root)
    const target = { repoRoot, id: start.id }
    expect(start).toMatchObject({ requestedMode: 'smoke', effectiveMode: 'smoke', state: 'ready', isolation: { userData: 'isolated', home: 'isolated' } })
    expect(start.providers).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'codex', fixture: true })]))
    expect(start.supervisor?.identityKey).toBeTruthy()
    expect(start.observer?.identityKey).toBeTruthy()
    expect(appList({ repoRoot })).toEqual(expect.arrayContaining([expect.objectContaining({ id: start.id })]))
    expect(appStatus(target).liveness).toMatchObject({ app: 'alive', observer: 'alive', daemon: 'alive', supervisor: 'alive' })
    expect(existsSync(join(start.workspace, '.git'))).toBe(true)
    expect(JSON.parse(readFileSync(join(start.userDataDir, 'recent-folders.json'), 'utf8'))).toContain(start.workspace)
    const marker = join(start.userDataDir, 'retained.txt')
    writeFileSync(marker, 'retained through restart')

    const first = await evaluateAt(start.cdpPort!)
    try {
      expect(faultArm({ ...target, kind: 'ipc-count' })).toMatchObject({ armed: true, triggered: false })
      await first.evaluate(`console.warn('wave1a before reload 全角')`)
      await first.evaluate('window.scry.activeRuns()')
      expect(faultStatus(target)).toMatchObject({ kind: 'ipc-count', triggered: true, triggerCount: 1 })
      expect(Object.keys(faultStatus(target).ipcCounts).length).toBeGreaterThan(0)
      await expect.poll(() => readObserverLogs(start.observerDir, { kind: 'console', level: 'warning' }), { timeout: 5000 })
        .toEqual(expect.arrayContaining([expect.objectContaining({ args: ['wave1a before reload 全角'], generation: start.observerGeneration })]))
      await cdpDeadline(first.cdp.send('Page.reload'), 4000)
    } finally { first.cdp.close() }
    await vi.waitFor(() => expect(readObserverLogs(start.observerDir, { kind: 'lifecycle' }).filter(row => row.event === 'gap')).toHaveLength(2), { timeout: 8000 })

    let next = await evaluateAt(start.cdpPort!)
    try {
      await next.evaluate(`console.log('wave1a after reload'); setTimeout(() => { throw new Error('wave1a observer exception') }, 0)`)
      const conv = await next.evaluate(`window.scry.conversations.create(${JSON.stringify(start.workspace)})`)
      const read = () => next.evaluate(`window.scry.conversations.read(${JSON.stringify(conv.id)})`)
      const prompt = 'wave1a durable send 日本語'
      const preview = await next.evaluate(`window.scry.conversations.preview(${JSON.stringify(conv.id)}, {providerId:'codex'})`)
      const request = { conversationId: conv.id, providerId: 'codex', expectedRevision: preview.revision, expectedContinuationKey: preview.target.continuationKey,
        commandId: randomUUID(), prompt, selectedItems: [] }
      expect(faultArm({ ...target, kind: 'send-lost', phase: 'after-commit', conv: conv.id, prompt })).toMatchObject({ armed: true })
      await expect(next.evaluate(`window.scry.conversations.send(${JSON.stringify(request)})`)).rejects.toThrow('fixture: send-lost after-commit')
      const receipt = faultStatus(target)
      expect(receipt).toMatchObject({ armed: false, triggered: true, triggerCount: 1, observedRunId: expect.any(String) })
      await vi.waitFor(async () => expect((await read()).turns.find((turn: {runId: string}) => turn.runId === receipt.observedRunId)).toMatchObject({
        delivery: { outcome: 'completed' }, history: { userText: prompt }
      }), { timeout: 15_000 })
      const forkRequest = { conversationId: conv.id, expectedRevision: (await read()).summary.revision, sourceRunId: receipt.observedRunId, commandId: randomUUID() }
      faultArm({ ...target, kind: 'fork-lost', phase: 'before-commit', conv: conv.id })
      await expect(next.evaluate(`window.scry.conversations.fork(${JSON.stringify(forkRequest)})`)).rejects.toThrow('fixture: fork-lost before-commit')
      expect(faultStatus(target)).toMatchObject({ triggered: true, triggerCount: 1, observedRunId: null })
      expect(faultArm({ ...target, kind: 'late-history', conv: conv.id, prompt })).toMatchObject({ armed: true, released: false })
      expect((await read()).turns[0]).toMatchObject({ runId: receipt.observedRunId, unavailableReason: 'fixture: archive pending' })
      expect((await read()).turns[0]).not.toHaveProperty('history')
      expect(faultStatus(target)).toMatchObject({ armed: true, triggered: true, triggerCount: 1, observedRunId: receipt.observedRunId })
      await vi.waitFor(() => expect(readObserverLogs(start.observerDir, { kind: 'exceptions' }).some(row => JSON.stringify(row).includes('wave1a observer exception'))).toBe(true))
      const replacement = await appRestart(target)
      expect(replacement).toMatchObject({ state: 'ready', daemon: { identityKey: start.daemon?.identityKey } })
      expect(replacement).toHaveProperty('cdpPort')
      next.cdp.close()
      next = await evaluateAt(replacement.cdpPort!)
      await next.evaluate(`window.__releaseEvents = []; window.scry.onDataUpdated(event => window.__releaseEvents.push(event)); true`)
      expect((await read()).turns[0]).toMatchObject({ runId: receipt.observedRunId, unavailableReason: 'fixture: archive pending' })
      expect((await read()).turns[0]).not.toHaveProperty('history')
      expect(faultStatus(target)).toMatchObject({ triggerCount: 1, observedRunId: receipt.observedRunId })
      expect(faultRelease({ ...target, kind: 'late-history' })).toMatchObject({ released: true, armed: false })
      await vi.waitFor(async () => expect(await next.evaluate('window.__releaseEvents')).toEqual(expect.arrayContaining([
        { kind: 'turn_recorded', runId: receipt.observedRunId }
      ])), { timeout: 5000 })
      expect((await read()).turns[0]).toMatchObject({ history: { userText: prompt } })
      expect(faultClear(target)).toMatchObject({ armed: false, triggered: false, released: false, triggerCount: 0 })
      const calls = readFileSync(join(start.root, 'smoke-calls.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
      expect(calls.filter(call => call.operation === 'run')).toHaveLength(1)
      expect(calls.some(call => call.operation === 'fork')).toBe(false)
      expect(readObserverLogs(start.observerDir, { kind: 'console' })).toEqual(expect.arrayContaining([expect.objectContaining({ args: ['wave1a after reload'] })]))
      const busy = await next.evaluate(`window.scry.conversations.create(${JSON.stringify(start.workspace)})`)
      const controls = await next.evaluate(`window.scry.conversations.preview(${JSON.stringify(busy.id)}, {providerId:'codex'})`)
      const busySend = { ...request, conversationId: busy.id, expectedRevision: controls.revision, expectedContinuationKey: controls.target.continuationKey,
        commandId: randomUUID(), prompt: 'dock badge question smoke' }
      const running = await next.evaluate(`window.scry.conversations.send(${JSON.stringify(busySend)})`)
      expect(running).toMatchObject({ status: 'accepted', runId: expect.any(String) })
      await expect(appRestart(target)).rejects.toMatchObject({ code: 'active_runs', exitCode: 5, details: { runIds: [running.runId] } })
      await next.evaluate(`window.scry.stop(${JSON.stringify(running.runId)})`)
      await vi.waitFor(async () => expect((await next.evaluate('window.scry.activeRuns()')).every((run: {done?: boolean}) => run.done)).toBe(true), { timeout: 10_000 })
      const before = await next.evaluate('performance.timeOrigin')
      const crash = await appCrash({ ...target, target: 'renderer' })
      expect(crash).toMatchObject({ state: 'renderer-crashed', rendererCrashTimeOrigin: before })
      const offline = () => dbQuery({ ...target, sql: 'SELECT 42 AS answer', offline: true, lifecycleHooks: offlineLifecycle })
      const unavailable = vi.spyOn(observer, 'waitForTarget').mockRejectedValueOnce(new Error('renderer not available'))
      try {
        await expect(offline()).rejects.toMatchObject({ code: 'app_offline_state_conflict' })
        expect(appStatus(target)).toMatchObject({ state: 'renderer-crashed', generation: crash.generation,
          liveness: { app: 'alive', daemon: 'alive' } })
      } finally { unavailable.mockRestore() }
      const recovered = await evaluateAt(replacement.cdpPort!)
      try { expect(await recovered.evaluate('performance.timeOrigin')).toBeGreaterThan(before) } finally { recovered.cdp.close() }
      const stopInstanceProcesses = daemon.stopInstanceProcesses
      const stop = vi.spyOn(daemon, 'stopInstanceProcesses').mockImplementationOnce(record => {
        expect(loadInstance(repoRoot, start.id)).toMatchObject({ state: 'ready', generation: crash.generation + 1 })
        return stopInstanceProcesses(record)
      })
      try {
        await expect(offline()).resolves.toMatchObject({ rows: [{ answer: 42 }] })
        expect(stop).toHaveBeenCalledOnce()
      } finally { stop.mockRestore() }
      expect(appStatus(target)).toMatchObject({ state: 'ready', liveness: { app: 'alive', daemon: 'alive' } })
      expect(appStatus(target).daemon?.identityKey).not.toBe(start.daemon?.identityKey)
    } finally { next.cdp.close() }
    expect(appLogs(target).app?.available).toBe(true)
    const beforeAppCrash = appStatus(target)
    expect(await appCrash({ ...target, target: 'app' })).toMatchObject({ state: 'app-crashed', crash: { signalled: true } })
    expect(readFileSync(marker, 'utf8')).toBe('retained through restart')
    const restarted = await appRestart(target)
    expect(restarted).toMatchObject({ state: 'ready', userDataDir: start.userDataDir, workspace: start.workspace,
      daemon: { identityKey: beforeAppCrash.daemon?.identityKey } })
    expect(appStatus(target).app?.identityKey).not.toBe(beforeAppCrash.app?.identityKey)
    await expect(appStop({ ...target, keepData: true })).resolves.toMatchObject({ state: 'stopped', cleanup: { status: 'stopped' } })
    expect(readFileSync(marker, 'utf8')).toBe('retained through restart')
    const doctor = await runDoctor({ repoRoot, fix: true })
    expect(doctor.nodeSqlite.status).toBe('ready')
    expect(doctor.instances).toEqual(expect.arrayContaining([expect.objectContaining({ id: start.id, state: 'stopped', removed: false })]))
    expect(appRemove(target)).toEqual({ id: start.id, state: 'destroyed' })
  }, 120_000)

  it('does not inherit the parent smoke mode or share HOME in real and none modes', async () => {
    vi.stubEnv('SCRY_DAEMON_SMOKE_PROVIDER', '1')
    vi.stubEnv('SCRY_ELECTRON_SMOKE_PROVIDER', '1')
    vi.stubEnv('SCRY_ELECTRON_SMOKE_SIDE_CHAT', '1')
    vi.stubEnv('ELECTRON_RUN_AS_NODE', '1')
    for (const mode of ['real', 'none'] as const) {
      const app = await appStart({ repoRoot, name: `${namePrefix}${mode}`, provider: mode, home: 'empty', noObserver: true,
        ...(mode === 'real' ? { only: 'codex' } : {}) })
      track(app.root)
      expect(app).toMatchObject({ requestedMode: mode, effectiveMode: mode, observerCoverage: 'current_connection_only' })
      expect(app.providers.every(provider => !provider.fixture)).toBe(true)
      await expect(appStop({ repoRoot, id: app.id })).resolves.toMatchObject({ state: 'destroyed' })
    }
  }, 100_000)

  it('doctor removes only dead metadata and leaves the stopped directory intact', async () => {
    const dead = createInstanceLayout({ repoRoot, kind: 'daemon', alias: `${namePrefix}dead`, homeMode: 'empty' })
    const kept = createInstanceLayout({ repoRoot, kind: 'daemon', alias: `${namePrefix}kept`, homeMode: 'empty' })
    try {
      saveInstance(repoRoot, dead)
      saveInstance(repoRoot, { ...kept, state: 'stopped' })
      const result = await runDoctor({ repoRoot, fix: true, abiTarget: 'node' })
      expect(result.instances).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: dead.id, removed: true, status: 'dead' }),
        expect.objectContaining({ id: kept.id, removed: false, state: 'stopped' })
      ]))
      expect(existsSync(dead.root)).toBe(true)
      expect(existsSync(kept.root)).toBe(true)
      expect(result.fixes).not.toHaveProperty('gitHooks')
    } finally {
      for (const layout of [dead, kept]) {
        removeInstanceRecord(repoRoot, layout.id)
        rmSync(layout.root, { recursive: true, force: true })
      }
    }
  }, 60_000)

  it('skips symlinked credential directories at cleanup and rejects them at copy', () => {
    const root = mkdtempSync('/tmp/scry-dev-stage-links-')
    const external = mkdtempSync('/tmp/scry-dev-external-auth-')
    const home = join(root, 'home')
    const source = join(root, 'source')
    const sentinel = join(external, 'auth.json')
    try {
      mkdirSync(home)
      mkdirSync(source)
      mkdirSync(join(home, '.pi/agent'), { recursive: true })
      writeFileSync(join(home, '.pi/agent/auth.json'), 'internal')
      writeFileSync(join(source, 'auth.json'), 'source')
      writeFileSync(sentinel, 'external')
      symlinkSync(external, join(home, '.codex'), 'dir')
      removeStagedAuth({ homeMode: 'staged', homeDir: home, root })
      expect(readFileSync(sentinel, 'utf8')).toBe('external')
      expect(existsSync(join(home, '.pi/agent/auth.json'))).toBe(false)
      expect(() => stageProviderHome({ homeDir: home, instanceRoot: root, only: 'codex', copyAuth: true, sourceEnv: { CODEX_HOME: source } }))
        .toThrow(expect.objectContaining({ code: 'unsafe_staged_auth_path' }))
      expect(readFileSync(sentinel, 'utf8')).toBe('external')
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(external, { recursive: true, force: true })
    }
  })

  it('stages only selected provider files, never directories or the native session store', () => {
    const root = mkdtempSync('/tmp/scry-dev-stage-')
    const home = join(root, 'home')
    const source = join(root, 'native-codex')
    try {
      for (const dir of [home, source]) mkdirSync(dir)
      writeFileSync(join(source, 'auth.json'), '{"fixture":true}')
      writeFileSync(join(source, 'sessions.jsonl'), '{"native":true}')
      expect(stageProviderHome({ homeDir: home, instanceRoot: root, only: 'codex', copyAuth: true, sourceEnv: { CODEX_HOME: source } }).copied).toEqual(['.codex/auth.json'])
      expect(existsSync(join(home, '.codex/sessions.jsonl'))).toBe(false)
      expect(() => stageProviderHome({ homeDir: home, instanceRoot: root, only: 'antigravity' })).toThrow('cannot use this staged login')
      expect(() => stageProviderHome({ homeDir: home, instanceRoot: root, only: 'rotom' })).toThrow('cannot use this staged login')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})
