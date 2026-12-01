import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { startRecorderDaemon, stopRecorderDaemon } from '../core/turn-recorder/daemon'
import { stopRequestPath } from '../core/turn-recorder/daemon-stop-request'
import { recorderDaemonStatus } from '../core/turn-recorder/daemon-transport'
import { ownerPath, processAlive, type DaemonOwner } from '../core/turn-recorder/daemon-owner'

const START_DELAYS_MS = [0, 10, 25, 50, 100, 200, 300]
const EXIT_BUDGET_MS = 2_500
const STARTUP_STOP_LIMIT_MS = 1_000
const HOLD_WINDOW_MS = 300
const NOTHING_RUNNING_LIMIT_MS = 500
const STALE_REQUEST_AGE_MS = 2_000
const SEAM_HOLD_MS = 200

let cliBundle: string
const roots: string[] = []
const sockets: string[] = []
const children: ChildProcess[] = []

beforeAll(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'scry-stop-during-start-bundle-'))
  roots.push(directory)
  cliBundle = join(directory, 'cli.mjs')
  await build({ entryPoints: [resolve('src/cli/scry.ts')], outfile: cliBundle, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' })
}, 120_000)

afterAll(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  for (const socketPath of sockets.splice(0)) {
    for (const suffix of ['', '.owner.json', '.stop-request.json', '.listen.lock']) await rm(`${socketPath}${suffix}`, { recursive: true, force: true })
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

function delay(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

async function fixture(): Promise<{ workspace: string; env: NodeJS.ProcessEnv; socketPath: string }> {
  const workspace = await mkdtemp(join(tmpdir(), 'scry-stop-during-start-'))
  roots.push(workspace)
  await writeFile(join(workspace, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1, enabled: true, workspaceId: 'stop-during-start', dataDir: '.scry', capture: { diff: false }
  }))
  const socketPath = join(tmpdir(), `scry-${basename(workspace)}.sock`)
  sockets.push(socketPath)
  const env = { ...process.env, SCRY_RECORDER_SOCKET: socketPath, SCRY_RECORDER_IDLE_MS: '1800000' }
  return { workspace, env, socketPath }
}

function run(args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [cliBundle, ...args], { env, stdio: ['ignore', 'pipe', 'ignore'] })
    children.push(child)
    let stdout = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => { stdout += chunk })
    child.once('exit', (code) => resolvePromise({ code, stdout }))
  })
}

function launch(args: string[], env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, [cliBundle, ...args], { env, stdio: 'ignore' })
  children.push(child)
  return child
}

async function waitForExit(child: ChildProcess, deadlineMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true
  await Promise.race([
    new Promise<void>((resolvePromise) => child.once('exit', () => resolvePromise())),
    delay(deadlineMs)
  ])
  return child.exitCode !== null || child.signalCode !== null
}

async function waitForGone(pid: number, deadlineMs: number): Promise<boolean> {
  const deadline = Date.now() + deadlineMs
  do {
    if (!processAlive(pid)) return true
    await delay(20)
  } while (Date.now() < deadline)
  return false
}

async function socketAnswers(env: NodeJS.ProcessEnv, workspace: string): Promise<boolean> {
  return (await recorderDaemonStatus(workspace, env)).running
}

async function markerPid(socketPath: string): Promise<number | undefined> {
  const marker = JSON.parse(await readFile(ownerPath(socketPath), 'utf8').catch(() => 'null')) as DaemonOwner | null
  return marker?.pid
}

async function forcedStopLogged(workspace: string): Promise<boolean> {
  const log = await readFile(join(workspace, '.scry', 'logs', 'recorder.log'), 'utf8').catch(() => '')
  return log.includes('daemon_handoff_forced_stop')
}

describe('a stop that arrives while the recorder daemon is starting', () => {
  it.each(START_DELAYS_MS)('stops a `recorder start` %ims after launch', async (delayMs) => {
    const { workspace, env, socketPath } = await fixture()
    const launcher = launch(['recorder', 'start', '--workspace', workspace, '--quiet'], env)
    await delay(delayMs)
    expect(await stopRecorderDaemon(workspace, env)).toBe('stopped')
    expect(await waitForExit(launcher, EXIT_BUDGET_MS)).toBe(true)
    expect([launcher.exitCode, launcher.signalCode]).toEqual([0, null])
    const pid = await markerPid(socketPath)
    expect(pid === undefined || await waitForGone(pid, EXIT_BUDGET_MS)).toBe(true)
    expect(await socketAnswers(env, workspace)).toBe(false)
    expect(await forcedStopLogged(workspace)).toBe(false)
  }, 30_000)

  it.each(START_DELAYS_MS)('stops a `recorder serve` %ims after launch', async (delayMs) => {
    const { workspace, env } = await fixture()
    const serve = launch(['recorder', 'serve', '--workspace', workspace], env)
    await delay(delayMs)
    expect(await stopRecorderDaemon(workspace, env)).toBe('stopped')
    expect(await waitForExit(serve, EXIT_BUDGET_MS)).toBe(true)
    expect([serve.exitCode, serve.signalCode]).toEqual([0, null])
    expect(await socketAnswers(env, workspace)).toBe(false)
    expect(await forcedStopLogged(workspace)).toBe(false)
  }, 30_000)

  it.each(START_DELAYS_MS)('lets the CLI stop report the daemon it stops, %ims after launching `recorder serve`', async (delayMs) => {
    const { workspace, env } = await fixture()
    const serve = launch(['recorder', 'serve', '--workspace', workspace], env)
    await delay(delayMs)
    const result = await run(['recorder', 'stop', '--workspace', workspace], env)
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout.trim())).toEqual({ stopped: true, outcome: 'stopped' })
    expect(await waitForExit(serve, EXIT_BUDGET_MS)).toBe(true)
    expect([serve.exitCode, serve.signalCode]).toEqual([0, null])
    expect(await socketAnswers(env, workspace)).toBe(false)
  }, 30_000)

  it('exits on its own within a second while the daemon is started but not listening yet', async () => {
    const { workspace, env, socketPath } = await fixture()
    const lockDir = `${socketPath}.listen.lock`
    await mkdir(lockDir, { recursive: true, mode: 0o700 })
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'startup-window' }))
    const serve = launch(['recorder', 'serve', '--workspace', workspace], env)
    await delay(150)
    expect(serve.exitCode).toBeNull()
    expect(await socketAnswers(env, workspace)).toBe(false)

    const stopped = run(['recorder', 'stop', '--workspace', workspace], env)
    await delay(HOLD_WINDOW_MS)
    const releasedAt = Date.now()
    await rm(lockDir, { recursive: true, force: true })

    const result = await stopped
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout.trim())).toEqual({ stopped: true, outcome: 'stopped' })
    expect(await waitForExit(serve, STARTUP_STOP_LIMIT_MS)).toBe(true)
    expect(Date.now() - releasedAt).toBeLessThanOrEqual(STARTUP_STOP_LIMIT_MS)
    expect([serve.exitCode, serve.signalCode]).toEqual([0, null])
    expect(await socketAnswers(env, workspace)).toBe(false)
    expect(await forcedStopLogged(workspace)).toBe(false)
  }, 30_000)

  it('returns not_running quickly when nothing is starting', async () => {
    const { workspace, env } = await fixture()
    const startedAt = Date.now()
    const result = await run(['recorder', 'stop', '--workspace', workspace], env)
    const elapsedMs = Date.now() - startedAt
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout.trim())).toEqual({ stopped: false, outcome: 'not_running' })
    expect(elapsedMs).toBeLessThan(NOTHING_RUNNING_LIMIT_MS)
  }, 20_000)

  it('reports unknown, never not_running, when a start outlasts the stop window', async () => {
    const { workspace, env, socketPath } = await fixture()
    const lockDir = `${socketPath}.listen.lock`
    await mkdir(lockDir, { recursive: true, mode: 0o700 })
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'slow-start' }))
    const serve = launch(['recorder', 'serve', '--workspace', workspace], env)
    await delay(150)
    const result = await run(['recorder', 'stop', '--workspace', workspace], env)
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout.trim())).toEqual({ stopped: false, outcome: 'unknown' })
    await rm(lockDir, { recursive: true, force: true })
    expect(await waitForExit(serve, STARTUP_STOP_LIMIT_MS * 2)).toBe(true)
    expect([serve.exitCode, serve.signalCode]).toEqual([0, null])
    expect(await socketAnswers(env, workspace)).toBe(false)
  }, 30_000)

  it('ignores a stop request that predates the daemon process', async () => {
    const { workspace, env, socketPath } = await fixture()
    const requestPath = `${socketPath}.stop-request.json`
    await writeFile(requestPath, JSON.stringify({ schemaVersion: 1, pid: null, requestedAt: Date.now() - STALE_REQUEST_AGE_MS }))
    const serve = launch(['recorder', 'serve', '--workspace', workspace], env)
    await delay(800)
    expect(serve.exitCode).toBeNull()
    expect(await socketAnswers(env, workspace)).toBe(true)
    expect(await readFile(requestPath, 'utf8').catch(() => null)).toBeNull()
    expect(await stopRecorderDaemon(workspace, env)).toBe('stopped')
    expect(await waitForExit(serve, EXIT_BUDGET_MS)).toBe(true)
    expect([serve.exitCode, serve.signalCode]).toEqual([0, null])
  }, 30_000)

  it('returns not_running without withdrawing the request while a launch is still cold-starting', async () => {
    const { workspace, env, socketPath } = await fixture()
    const launching = startRecorderDaemon({
      workspace,
      scriptPath: cliBundle,
      env,
      waitForReady: false,
      launchedAt: Date.now(),
      onLaunchStep: async (step) => { if (step === 'before_start_lock') await delay(1_000) }
    })
    await delay(50)
    const stopStartedAt = Date.now()
    const outcome = await stopRecorderDaemon(workspace, env)
    expect(outcome).toBe('not_running')
    expect(Date.now() - stopStartedAt).toBeLessThan(NOTHING_RUNNING_LIMIT_MS)
    expect(JSON.parse(await readFile(stopRequestPath(socketPath), 'utf8'))).toMatchObject({ pid: null })

    const result = await launching
    expect(result.started).toBe(false)
    expect(result.status.running).toBe(false)
    expect(await readFile(ownerPath(socketPath), 'utf8').catch(() => null)).toBeNull()
    expect(await socketAnswers(env, workspace)).toBe(false)
    expect(await readFile(stopRequestPath(socketPath), 'utf8').catch(() => null)).toBeNull()
  }, 20_000)

  it('stops the daemon when the request lands between claiming the launch and spawning it', async () => {
    const { workspace, env, socketPath } = await fixture()
    const lockDir = `${socketPath}.listen.lock`
    await mkdir(lockDir, { recursive: true, mode: 0o700 })
    await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: 'seam' }))
    const stopping = (async (): Promise<string> => {
      await delay(50)
      return stopRecorderDaemon(workspace, env)
    })()
    const launching = startRecorderDaemon({
      workspace,
      scriptPath: cliBundle,
      env,
      launchedAt: Date.now(),
      onLaunchStep: async (step) => {
        if (step !== 'before_spawn') return
        const deadline = Date.now() + 5_000
        while (Date.now() < deadline && !await readFile(stopRequestPath(socketPath), 'utf8').catch(() => null)) await delay(10)
        await delay(SEAM_HOLD_MS)
      }
    })
    const outcome = await stopping
    await rm(lockDir, { recursive: true, force: true })
    const launchResult = await launching
    expect(outcome).toBe('stopped')
    expect(launchResult.started).toBe(false)
    await delay(500)
    expect(await socketAnswers(env, workspace)).toBe(false)
    expect(await readFile(stopRequestPath(socketPath), 'utf8').catch(() => null)).toBeNull()
    expect(await readFile(ownerPath(socketPath), 'utf8').catch(() => null)).toBeNull()
  }, 25_000)

  it('reports started:false when its own child leaves before it serves', async () => {
    const { workspace, env, socketPath } = await fixture()
    const packageRoot = join(workspace, 'stub-package')
    await mkdir(packageRoot, { recursive: true })
    await writeFile(join(packageRoot, 'package.json'), JSON.stringify({ name: '@ali/scry-turn-recorder', version: '0.2.96' }))
    const stub = join(packageRoot, 'cli.mjs')
    await writeFile(stub, [
      "import { writeFile } from 'node:fs/promises'",
      `const socketPath = ${JSON.stringify(socketPath)}`,
      "const marker = { schemaVersion: 1, pid: process.pid, instanceId: process.env.SCRY_RECORDER_OWNER_TOKEN, state: 'running', createdAt: Date.now(), recorderVersion: '0.2.96', socketPath }",
      `await writeFile(${JSON.stringify(`${socketPath}.owner.json`)}, JSON.stringify(marker))`,
      "setTimeout(() => process.exit(0), 300)"
    ].join('\n'))

    const result = await startRecorderDaemon({ workspace, scriptPath: stub, env })
    expect(result.started).toBe(false)
    expect(result.status.running).toBe(false)
    expect(await readFile(`${socketPath}.owner.json`, 'utf8').catch(() => null)).toBeNull()
  }, 6_000)
})