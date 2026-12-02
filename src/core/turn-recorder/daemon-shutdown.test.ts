import { spawn, type ChildProcess } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { establishDeliveryBaseline } from './commit-delivery-baseline'
import {
  listenRecorderDaemon,
  recorderDaemonStatus,
  sendRecorderDaemonHook,
  stopRecorderDaemon
} from './daemon'
import { ownerPath, pathExists, type DaemonOwner } from './daemon-owner'
import { daemonRequest } from './daemon-transport'
import { readJson, writeJsonAtomic } from './io'
import * as recorder from './recorder'
import { recorderOpenPath, recorderSessionRoot, type RecorderOpenTurnState } from './runtime-state'
import * as store from './store'

let bundleDir = ''
let daemonListenEntry = ''

beforeAll(async () => {
  bundleDir = await realpath(await mkdtemp(join(tmpdir(), 'scry-daemon-shutdown-bundle-')))
  daemonListenEntry = join(bundleDir, 'daemon-listen.mjs')
  await build({
    entryPoints: [resolve('src/core/turn-recorder/daemon-listen.ts')],
    outfile: daemonListenEntry,
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    logLevel: 'silent'
  })
}, 30_000)

afterAll(async () => {
  if (bundleDir) await rm(bundleDir, { recursive: true, force: true })
})

it('close waits for the background summary warmup before releasing the workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scry-daemon-warmup-'))
  const env = { SCRY_RECORDER_SOCKET: join(tmpdir(), `${basename(root)}.sock`) }
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1, enabled: true, workspaceId: 'warmup-fixture', capture: { diff: false }
  }))
  let releaseWarmup!: () => void
  const warmup = new Promise<void>(resolve => { releaseWarmup = resolve })
  const summaries = vi.spyOn(store, 'listRecordSummaries').mockImplementation(async () => {
    await warmup
    return []
  })
  const daemon = await listenRecorderDaemon({ workspace: root, env, idleMs: 5_000 })
  try {
    expect(summaries).toHaveBeenCalledOnce()
    let closeFinished = false
    const closing = daemon.close().then(() => { closeFinished = true })
    await daemon.closed
    await expect(vi.waitFor(() => { expect(closeFinished).toBe(true) }, { timeout: 100, interval: 10 }))
      .rejects.toThrow()
    releaseWarmup()
    await closing
    expect(closeFinished).toBe(true)
  } finally {
    releaseWarmup()
    await daemon.close()
    summaries.mockRestore()
    await rm(root, { recursive: true, force: true })
  }
})

it('close waits for background hook delivery before releasing the workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scry-daemon-stop-'))
  const env = { SCRY_RECORDER_SOCKET: join(tmpdir(), `${basename(root)}.sock`) }
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1, enabled: true, workspaceId: 'shutdown-fixture', capture: { diff: false }
  }))
  let releaseDelivery!: () => void
  let deliveryStarted!: () => void
  const deliveryGate = new Promise<void>(resolve => { releaseDelivery = resolve })
  const started = new Promise<void>(resolve => { deliveryStarted = resolve })
  let deliveryFinished = false
  vi.spyOn(recorder, 'drainRecorderDelivery').mockImplementation(async () => {
    deliveryStarted()
    await deliveryGate
    deliveryFinished = true
  })
  const daemon = await listenRecorderDaemon({ workspace: root, env, idleMs: 5_000 })
  try {
    await sendRecorderDaemonHook({ workspace: root, provider: 'pi', event: 'UserPromptSubmit',
      payload: { session_id: 'shutdown', prompt: 'fixture' }, env })
    await started
    let closeFinished = false
    const closing = daemon.close().then(() => { closeFinished = true })
    await daemon.closed
    await expect(vi.waitFor(() => { expect(closeFinished).toBe(true) }, { timeout: 100, interval: 10 }))
      .rejects.toThrow()
    expect(deliveryFinished).toBe(false)
    releaseDelivery()
    await closing
    expect(deliveryFinished).toBe(true)
  } finally {
    releaseDelivery()
    await daemon.close()
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  }
})

it('exits naturally without forced stop when /v1/stop arrives during startup finalization', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scry-daemon-stop-startup-')))
  const socketDir = join(tmpdir(), `${basename(root)}-sock`)
  await mkdir(socketDir, { recursive: true })
  const socketPath = join(socketDir, 'recorder.sock')
  const markerPath = ownerPath(socketPath)
  const enteredFile = join(root, 'startup-probe-entered')
  const releaseFile = join(root, 'startup-probe-release')
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    workspaceId: 'stop-during-startup',
    capture: { diff: false }
  }))
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    XDG_STATE_HOME: join(root, 'state'),
    SCRY_AUTO_UPDATE: '0',
    SCRY_NO_UPDATE_CHECK: '1',
    SCRY_RECORDER_SOCKET: socketPath
  }
  const runnerPath = join(root, 'run-daemon.mjs')
  await writeFile(runnerPath, [
    "import { existsSync } from 'node:fs'",
    "import { writeFile } from 'node:fs/promises'",
    `import { serveRecorderDaemon } from ${JSON.stringify(daemonListenEntry)}`,
    'await serveRecorderDaemon({',
    `  workspace: ${JSON.stringify(root)},`,
    `  socketPath: ${JSON.stringify(socketPath)},`,
    '  env: process.env,',
    '  startupAfterListenProbe: async () => {',
    `    await writeFile(${JSON.stringify(enteredFile)}, 'entered\\n')`,
    `    while (!existsSync(${JSON.stringify(releaseFile)})) {`,
    '      await new Promise((done) => setTimeout(done, 10))',
    '    }',
    '  }',
    '})'
  ].join('\n'))

  let child: ChildProcess | undefined
  try {
    child = spawn(process.execPath, [runnerPath], {
      cwd: root,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stderr = ''
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
      child!.once('error', reject)
      child!.once('exit', (code, signal) => done({ code, signal }))
    })

    await vi.waitFor(async () => {
      expect(await pathExists(enteredFile)).toBe(true)
    }, { timeout: 5_000, interval: 10 })

    const owner = await readJson<DaemonOwner>(markerPath)
    expect(owner).toMatchObject({ pid: child.pid, state: 'running', socketPath })
    expect(await pathExists(socketPath)).toBe(true)

    const forcedStops: Array<{ reason: string; signal: string }> = []
    const stopPromise = stopRecorderDaemon(root, childEnv, {
      drainWaitMs: 2_000,
      sigtermWaitMs: 500,
      sigkillWaitMs: 500,
      onForcedStop: (reason, signal) => {
        forcedStops.push({ reason, signal })
      }
    })

    await vi.waitFor(async () => {
      expect((await recorderDaemonStatus(root, childEnv, 150)).running).toBe(false)
    }, { timeout: 2_000, interval: 15 })

    const releaseAt = Date.now()
    await writeFile(releaseFile, 'go\n')

    const stopped = await stopPromise
    const exit = await exited
    const elapsedAfterReleaseMs = Date.now() - releaseAt

    expect(stderr).toBe('')
    expect(stopped).toBe('stopped')
    expect(forcedStops).toEqual([])
    expect(exit).toEqual({ code: 0, signal: null })
    expect(elapsedAfterReleaseMs).toBeLessThan(1_500)
    expect(await pathExists(markerPath)).toBe(false)
    expect(await pathExists(socketPath)).toBe(false)
  } finally {
    await writeFile(releaseFile, 'cleanup\n').catch(() => undefined)
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
    await rm(socketPath, { force: true }).catch(() => undefined)
    await rm(markerPath, { force: true }).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

it('skips post-close warmup and cleans owner and socket when /v1/stop arrives before startup tail finishes', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scry-daemon-stop-tail-')))
  const socketDir = join(tmpdir(), `${basename(root)}-sock`)
  await mkdir(socketDir, { recursive: true })
  const socketPath = join(socketDir, 'recorder.sock')
  const markerPath = ownerPath(socketPath)
  const env = { ...process.env, SCRY_RECORDER_SOCKET: socketPath }
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    workspaceId: 'stop-before-tail',
    capture: { diff: false }
  }))
  const summaries = vi.spyOn(store, 'listRecordSummaries').mockResolvedValue([])
  try {
    const daemon = await listenRecorderDaemon({
      workspace: root,
      env,
      startupAfterListenProbe: async () => {
        const res = await daemonRequest(socketPath, { method: 'POST', path: '/v1/stop', timeoutMs: 1_000 })
        expect(res.statusCode).toBe(200)
        await vi.waitFor(async () => {
          expect((await recorderDaemonStatus(root, env, 150)).running).toBe(false)
        }, { timeout: 2_000, interval: 15 })
      }
    })
    await daemon.closed
    await daemon.close()
    expect(summaries).not.toHaveBeenCalled()
    expect(await pathExists(markerPath)).toBe(false)
    expect(await pathExists(socketPath)).toBe(false)
  } finally {
    summaries.mockRestore()
    await rm(socketPath, { force: true }).catch(() => undefined)
    await rm(markerPath, { force: true }).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

it('bounds the wait for a startup recovery that ignores the shutdown signal', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scry-daemon-stop-recovery-')))
  const socketDir = join(tmpdir(), `${basename(root)}-sock`)
  await mkdir(socketDir, { recursive: true })
  const socketPath = join(socketDir, 'recorder.sock')
  const markerPath = ownerPath(socketPath)
  const enteredFile = join(root, 'recovery-probe-entered')
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    workspaceId: 'stop-during-startup-recovery',
    capture: { diff: false }
  }))
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    XDG_STATE_HOME: join(root, 'state'),
    SCRY_AUTO_UPDATE: '0',
    SCRY_NO_UPDATE_CHECK: '1',
    SCRY_RECORDER_SOCKET: socketPath
  }
  const runnerPath = join(root, 'run-daemon-recovery.mjs')
  await writeFile(runnerPath, [
    "import { writeFile } from 'node:fs/promises'",
    `import { serveRecorderDaemon } from ${JSON.stringify(daemonListenEntry)}`,
    'await serveRecorderDaemon({',
    `  workspace: ${JSON.stringify(root)},`,
    `  socketPath: ${JSON.stringify(socketPath)},`,
    '  env: process.env,',
    '  shutdownDeadlineMs: 500,',
    '  startupRecoveryProbe: async () => {',
    `    await writeFile(${JSON.stringify(enteredFile)}, 'entered\\n')`,
    '    await new Promise((done) => {',
    '      const timer = setTimeout(done, 30_000)',
    '      timer.unref()',
    '    })',
    '  }',
    '})'
  ].join('\n'))

  let child: ChildProcess | undefined
  try {
    child = spawn(process.execPath, [runnerPath], {
      cwd: root,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stderr = ''
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
      child!.once('error', reject)
      child!.once('exit', (code, signal) => done({ code, signal }))
    })

    await vi.waitFor(async () => {
      expect(await pathExists(enteredFile)).toBe(true)
    }, { timeout: 5_000, interval: 10 })

    const forcedStops: Array<{ reason: string; signal: string }> = []
    const stopStartedAt = Date.now()
    const stopped = await stopRecorderDaemon(root, childEnv, {
      drainWaitMs: 3_000,
      sigtermWaitMs: 500,
      sigkillWaitMs: 500,
      onForcedStop: (reason, signal) => {
        forcedStops.push({ reason, signal })
      }
    })
    const exit = await exited
    const elapsedMs = Date.now() - stopStartedAt

    expect(stderr).toBe('')
    expect(stopped).toBe('stopped')
    expect(forcedStops).toEqual([])
    expect(exit).toEqual({ code: 0, signal: null })
    expect(elapsedMs).toBeLessThan(2_000)
    expect(await pathExists(markerPath)).toBe(false)
    expect(await pathExists(socketPath)).toBe(false)
    const daemonLog = await readFile(join(dirname(socketPath), 'logs', 'daemon.log'), 'utf8')
    expect(daemonLog).toMatch(/shutdown_deadline_ms=500 pending=\S*startup_recovery/)
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
    await rm(socketPath, { force: true }).catch(() => undefined)
    await rm(markerPath, { force: true }).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
}, 15_000)

it('redelivers commit notifications on next startup after interrupted startup recovery commits a record', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scry-daemon-redeliver-')))
  const dataRoot = join(root, '.scry')
  const socketDir = join(tmpdir(), `${basename(root)}-sock`)
  await mkdir(socketDir, { recursive: true })
  const socketPath = join(socketDir, 'recorder.sock')
  const markerPath = ownerPath(socketPath)
  const callsPath = join(root, 'commit-calls.jsonl')
  const hookPath = join(root, 'receiver.cjs')
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    workspaceId: 'interrupted-recovery-redeliver',
    capture: { diff: false }
  }))
  await writeFile(hookPath, `#!${process.execPath}
const fs = require('node:fs')
const n = JSON.parse(fs.readFileSync(0, 'utf8'))
fs.appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify({ recordId: n.recordId, sequence: n.sequence }) + '\\n')
`)
  await chmod(hookPath, 0o700)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    XDG_STATE_HOME: join(root, 'state'),
    SCRY_GRANT_DIR: join(root, 'grants'),
    SCRY_AUTO_UPDATE: '0',
    SCRY_NO_UPDATE_CHECK: '1',
    SCRY_RECORDER_SOCKET: socketPath,
    SCRY_RECORDER_COMMIT_HOOK: hookPath,
    SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT: 'interrupted-redeliver-v1'
  }
  await establishDeliveryBaseline(dataRoot, env.SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT!, 1)

  for (const sessionId of ['session-a', 'session-b']) {
    await recorder.handleRecorderHook({
      workspace: root,
      provider: 'pi',
      event: 'UserPromptSubmit',
      deferDelivery: true,
      env,
      payload: { session_id: sessionId, turn_id: `turn-${sessionId}`, prompt: `prompt-${sessionId}` }
    })
    const openFile = recorderOpenPath(recorderSessionRoot(dataRoot, 'pi', sessionId))
    const open = await readJson<RecorderOpenTurnState>(openFile)
    expect(open).toBeTruthy()
    await writeJsonAtomic(openFile, {
      ...open!,
      status: 'closing',
      closingAt: new Date().toISOString(),
      endReason: 'provider_terminal',
      terminalFallbackStatus: 'completed'
    }, { sync: false })
  }

  let stopped = false
  const interrupted = await recorder.recoverRecorder(
    root,
    env,
    async () => { stopped = true },
    undefined,
    { shouldStop: () => stopped }
  )
  expect(interrupted.recovered).toBe(1)

  const committedBeforeRestart = await store.listRecords(dataRoot)
  expect(committedBeforeRestart).toHaveLength(1)
  expect(await pathExists(callsPath)).toBe(false)
  expect((await store.commitNotificationStatus(dataRoot, env)).notifyBacklog).toBe(1)

  const runnerPath = join(root, 'run-daemon-next.mjs')
  await writeFile(runnerPath, [
    `import { serveRecorderDaemon } from ${JSON.stringify(daemonListenEntry)}`,
    'await serveRecorderDaemon({',
    `  workspace: ${JSON.stringify(root)},`,
    `  socketPath: ${JSON.stringify(socketPath)},`,
    '  env: process.env',
    '})'
  ].join('\n'))

  let child: ChildProcess | undefined
  try {
    child = spawn(process.execPath, [runnerPath], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    let stderr = ''
    child.stderr?.on('data', (chunk) => { stderr += String(chunk) })
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
      child!.once('error', reject)
      child!.once('exit', (code, signal) => done({ code, signal }))
    })

    const readDelivered = async (): Promise<Array<{ recordId: string; sequence: number }>> => {
      if (!await pathExists(callsPath)) return []
      const text = (await readFile(callsPath, 'utf8')).trim()
      return text ? text.split('\n').map(line => JSON.parse(line) as { recordId: string; sequence: number }) : []
    }

    await vi.waitFor(async () => {
      expect(await readDelivered()).toHaveLength(2)
      const status = await store.commitNotificationStatus(dataRoot, env)
      expect(status.notifyBacklog).toBe(0)
      expect(status.ackedThrough).toBe(2)
    }, { timeout: 5_000, interval: 25 })

    const delivered = await readDelivered()
    expect(delivered).toContainEqual({
      recordId: committedBeforeRestart[0].recordId,
      sequence: committedBeforeRestart[0].sequence
    })

    expect(await stopRecorderDaemon(root, env, { drainWaitMs: 2_000, sigtermWaitMs: 500, sigkillWaitMs: 500 })).toBe('stopped')
    expect(await exited).toEqual({ code: 0, signal: null })
    expect(stderr).toBe('')
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
    await rm(socketPath, { force: true }).catch(() => undefined)
    await rm(markerPath, { force: true }).catch(() => undefined)
    await rm(root, { recursive: true, force: true })
  }
}, 20_000)

interface ShutdownFixture {
  root: string
  dataRoot: string
  socketPath: string
  markerPath: string
  hookPath: string
  hookStarted: string
  hookCalls: string
  grandchildPid: string
  env: NodeJS.ProcessEnv
}

async function shutdownFixture(prefix: string): Promise<ShutdownFixture> {
  const root = await realpath(await mkdtemp(join(tmpdir(), `scry-shutdown-${prefix}-`)))
  const socketDir = join(tmpdir(), `${basename(root)}-sock`)
  await mkdir(socketDir, { recursive: true })
  const socketPath = join(socketDir, 'recorder.sock')
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1, enabled: true, workspaceId: `shutdown-${prefix}`, capture: { diff: false }
  }))
  const fixture: ShutdownFixture = {
    root,
    dataRoot: join(root, '.scry'),
    socketPath,
    markerPath: ownerPath(socketPath),
    hookPath: join(root, 'receiver.cjs'),
    hookStarted: join(root, 'hook-started'),
    hookCalls: join(root, 'hook-calls.jsonl'),
    grandchildPid: join(root, 'grandchild.pid'),
    env: {
      ...process.env,
      HOME: root,
      XDG_STATE_HOME: join(root, 'state'),
      SCRY_AUTO_UPDATE: '0',
      SCRY_NO_UPDATE_CHECK: '1',
      SCRY_RECORDER_SOCKET: socketPath,
      SCRY_RECORDER_COMMIT_HOOK: join(root, 'receiver.cjs'),
      SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT: 'shutdown-deadline-v1'
    }
  }
  await writeAckingHook(fixture)
  await establishDeliveryBaseline(fixture.dataRoot, 'shutdown-deadline-v1', 0)
  return fixture
}

async function writeAckingHook(fixture: ShutdownFixture): Promise<void> {
  await writeFile(fixture.hookPath, `#!${process.execPath}
const fs = require('node:fs')
const n = JSON.parse(fs.readFileSync(0, 'utf8'))
fs.appendFileSync(${JSON.stringify(fixture.hookCalls)}, JSON.stringify({ recordId: n.recordId, sequence: n.sequence }) + '\\n')
`)
  await chmod(fixture.hookPath, 0o700)
}

async function writeHangingHook(fixture: ShutdownFixture): Promise<void> {
  await writeFile(fixture.hookPath, `#!${process.execPath}
const fs = require('node:fs')
const { spawn } = require('node:child_process')
fs.readFileSync(0, 'utf8')
const grandchild = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' })
fs.writeFileSync(${JSON.stringify(fixture.grandchildPid)}, String(grandchild.pid))
fs.writeFileSync(${JSON.stringify(fixture.hookStarted)}, String(Date.now()))
setTimeout(() => {}, 30000)
`)
  await chmod(fixture.hookPath, 0o700)
}

async function seedPendingCommitNotification(fixture: ShutdownFixture): Promise<void> {
  await recorder.handleRecorderHook({
    workspace: fixture.root, provider: 'claude', event: 'UserPromptSubmit', deferDelivery: true, env: fixture.env,
    payload: { session_id: 'session-a', prompt: 'prompt' }
  })
  await recorder.handleRecorderHook({
    workspace: fixture.root, provider: 'claude', event: 'Stop', deferDelivery: true, env: fixture.env,
    payload: { session_id: 'session-a', timestamp: new Date().toISOString() }
  })
}

async function startShutdownDaemon(fixture: ShutdownFixture): Promise<{
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  stop: () => void
}> {
  const runnerPath = join(fixture.root, 'run-daemon.mjs')
  await writeFile(runnerPath, [
    `import { serveRecorderDaemon } from ${JSON.stringify(daemonListenEntry)}`,
    'await serveRecorderDaemon({',
    `  workspace: ${JSON.stringify(fixture.root)},`,
    `  socketPath: ${JSON.stringify(fixture.socketPath)},`,
    '  env: process.env',
    '})'
  ].join('\n'))
  const child = spawn(process.execPath, [runnerPath], {
    cwd: fixture.root, env: fixture.env, stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stderr?.on('data', () => undefined)
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => done({ code, signal }))
  })
  await vi.waitFor(async () => {
    expect((await recorderDaemonStatus(fixture.root, fixture.env, 150)).running).toBe(true)
  }, { timeout: 10_000, interval: 15 })
  return { exited, stop: () => { try { child.kill('SIGKILL') } catch {} } }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

it('stops within the shutdown deadline when the commit hook hangs, and keeps the notification pending', async () => {
  const fixture = await shutdownFixture('deadline')
  let daemon: Awaited<ReturnType<typeof startShutdownDaemon>> | undefined
  try {
    await writeHangingHook(fixture)
    await seedPendingCommitNotification(fixture)
    daemon = await startShutdownDaemon(fixture)
    await vi.waitFor(async () => {
      expect(await pathExists(fixture.hookStarted)).toBe(true)
    }, { timeout: 10_000, interval: 10 })

    const forcedStops: Array<{ reason: string; signal: string }> = []
    const stopStartedAt = Date.now()
    const stopped = await stopRecorderDaemon(fixture.root, fixture.env, {
      onForcedStop: (reason, signal) => { forcedStops.push({ reason, signal }) }
    })
    const elapsedMs = Date.now() - stopStartedAt
    const exit = await daemon.exited

    expect(stopped).toBe('stopped')
    expect(forcedStops).toEqual([])
    expect(exit).toEqual({ code: 0, signal: null })
    expect(elapsedMs).toBeLessThan(3_000)

    const daemonLog = await readFile(join(dirname(fixture.socketPath), 'logs', 'daemon.log'), 'utf8')
    expect(daemonLog).toMatch(/shutdown_deadline_ms=2000 pending=\S+/)
    expect(daemonLog).not.toContain(fixture.root)

    const afterAbort = await store.commitNotificationStatus(fixture.dataRoot, fixture.env)
    expect(afterAbort.notifyBacklog).toBe(1)
    expect(afterAbort.deadLetterCount ?? 0).toBe(0)

    await writeAckingHook(fixture)
    const resumed = await startShutdownDaemon(fixture)
    await vi.waitFor(async () => {
      expect((await store.commitNotificationStatus(fixture.dataRoot, fixture.env)).notifyBacklog).toBe(0)
    }, { timeout: 15_000, interval: 25 })
    expect(await readFile(fixture.hookCalls, 'utf8')).toContain('"sequence":1')
    expect(await stopRecorderDaemon(fixture.root, fixture.env)).toBe('stopped')
    expect(await resumed.exited).toEqual({ code: 0, signal: null })
  } finally {
    daemon?.stop()
    await rm(fixture.socketPath, { force: true }).catch(() => undefined)
    await rm(fixture.markerPath, { force: true }).catch(() => undefined)
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined)
  }
}, 60_000)

it('terminates the hook process group when the shutdown deadline aborts delivery', async () => {
  const fixture = await shutdownFixture('group')
  let daemon: Awaited<ReturnType<typeof startShutdownDaemon>> | undefined
  try {
    await writeHangingHook(fixture)
    await seedPendingCommitNotification(fixture)
    daemon = await startShutdownDaemon(fixture)
    await vi.waitFor(async () => {
      expect(await pathExists(fixture.grandchildPid)).toBe(true)
    }, { timeout: 10_000, interval: 10 })
    const grandchild = Number((await readFile(fixture.grandchildPid, 'utf8')).trim())
    expect(alive(grandchild)).toBe(true)

    const stopped = await stopRecorderDaemon(fixture.root, fixture.env)
    expect(stopped).toBe('stopped')
    expect(await daemon.exited).toEqual({ code: 0, signal: null })
    await vi.waitFor(() => {
      expect(alive(grandchild)).toBe(false)
    }, { timeout: 5_000, interval: 25 })
  } finally {
    daemon?.stop()
    await rm(fixture.socketPath, { force: true }).catch(() => undefined)
    await rm(fixture.markerPath, { force: true }).catch(() => undefined)
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined)
  }
}, 40_000)

it('keeps the notification pending across three shutdowns and delivers it on the fourth start', async () => {
  const fixture = await shutdownFixture('retry')
  let daemon: Awaited<ReturnType<typeof startShutdownDaemon>> | undefined
  try {
    await writeHangingHook(fixture)
    await seedPendingCommitNotification(fixture)
    for (let attempt = 0; attempt < 3; attempt++) {
      await rm(fixture.hookStarted, { force: true }).catch(() => undefined)
      daemon = await startShutdownDaemon(fixture)
      await vi.waitFor(async () => {
        expect(await pathExists(fixture.hookStarted)).toBe(true)
      }, { timeout: 10_000, interval: 10 })
      expect(await stopRecorderDaemon(fixture.root, fixture.env)).toBe('stopped')
      expect(await daemon.exited).toEqual({ code: 0, signal: null })
      const status = await store.commitNotificationStatus(fixture.dataRoot, fixture.env)
      expect(status.notifyBacklog).toBe(1)
      expect(status.deadLetterCount ?? 0).toBe(0)
      expect(status.retryCount ?? 0).toBe(0)
    }

    await writeAckingHook(fixture)
    daemon = await startShutdownDaemon(fixture)
    await vi.waitFor(async () => {
      expect((await store.commitNotificationStatus(fixture.dataRoot, fixture.env)).notifyBacklog).toBe(0)
    }, { timeout: 15_000, interval: 25 })
    expect(await readFile(fixture.hookCalls, 'utf8')).toContain('"sequence":1')
    expect(await stopRecorderDaemon(fixture.root, fixture.env)).toBe('stopped')
    expect(await daemon.exited).toEqual({ code: 0, signal: null })
  } finally {
    daemon?.stop()
    await rm(fixture.socketPath, { force: true }).catch(() => undefined)
    await rm(fixture.markerPath, { force: true }).catch(() => undefined)
    await rm(fixture.root, { recursive: true, force: true }).catch(() => undefined)
  }
}, 90_000)
