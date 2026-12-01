import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { OWNER_TOKEN_ENV, startRecorderDaemon, stopRecorderDaemon } from './daemon'
import { recorderDaemonStatus } from './daemon-transport'
import { ownerPath, processAlive, type DaemonOwner } from './daemon-owner'

const START_DELAYS_MS = [0, 10, 25, 50, 100, 200, 300, 400, 600]
const EXIT_BUDGET_MS = 2_500

let cliBundle: string
const roots: string[] = []
const sockets: string[] = []
const children: ChildProcess[] = []

beforeAll(async () => {
  const directory = await mkdtemp(join(tmpdir(), 'scry-startup-stop-bundle-'))
  roots.push(directory)
  cliBundle = join(directory, 'cli.mjs')
  await build({ entryPoints: [resolve('src/cli/scry.ts')], outfile: cliBundle, bundle: true, platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent' })
}, 120_000)

afterAll(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  for (const socketPath of sockets.splice(0)) {
    for (const suffix of ['', '.owner.json', '.stop-request.json']) await rm(`${socketPath}${suffix}`, { force: true })
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function fixture(): Promise<{ workspace: string; env: NodeJS.ProcessEnv; socketPath: string }> {
  const workspace = await mkdtemp(join(tmpdir(), 'scry-startup-stop-'))
  roots.push(workspace)
  await writeFile(join(workspace, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1, enabled: true, workspaceId: 'startup-stop', dataDir: '.scry', capture: { diff: false }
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
    new Promise<void>((resolvePromise) => setTimeout(resolvePromise, deadlineMs))
  ])
  return child.exitCode !== null || child.signalCode !== null
}

async function socketAnswers(env: NodeJS.ProcessEnv, workspace: string): Promise<boolean> {
  return (await recorderDaemonStatus(workspace, env)).running
}

async function markerPid(socketPath: string): Promise<number | undefined> {
  const marker = JSON.parse(await readFile(ownerPath(socketPath), 'utf8').catch(() => 'null')) as DaemonOwner | null
  return marker?.pid
}

describe('a stop that arrives while the recorder daemon is starting', () => {
  it.each(START_DELAYS_MS)('stops a `recorder start` %ims after launch', async (delayMs) => {
    const { workspace, env, socketPath } = await fixture()
    const launcher = launch(['recorder', 'start', '--workspace', workspace, '--quiet'], env)
    await new Promise((resolvePromise) => setTimeout(resolvePromise, delayMs))
    const startedAt = Date.now()
    expect(await stopRecorderDaemon(workspace, env)).toBe('stopped')
    expect(Date.now() - startedAt).toBeLessThan(EXIT_BUDGET_MS)
    expect(await waitForExit(launcher, EXIT_BUDGET_MS)).toBe(true)
    expect(launcher.exitCode).toBe(0)
    const pid = await markerPid(socketPath)
    expect(pid === undefined || !processAlive(pid)).toBe(true)
    expect(await socketAnswers(env, workspace)).toBe(false)
  }, 30_000)

  it.each(START_DELAYS_MS)('stops a `recorder serve` %ims after launch', async (delayMs) => {
    const { workspace, env, socketPath } = await fixture()
    const serve = launch(['recorder', 'serve', '--workspace', workspace], env)
    await new Promise((resolvePromise) => setTimeout(resolvePromise, delayMs))
    const startedAt = Date.now()
    expect(await stopRecorderDaemon(workspace, env)).toBe('stopped')
    expect(Date.now() - startedAt).toBeLessThan(EXIT_BUDGET_MS)
    expect(await waitForExit(serve, EXIT_BUDGET_MS)).toBe(true)
    expect(serve.exitCode).toBe(0)
    const pid = await markerPid(socketPath)
    expect(pid === undefined || !processAlive(pid)).toBe(true)
    expect(await socketAnswers(env, workspace)).toBe(false)
  }, 30_000)

  it('prints an outcome that matches the daemon it actually stopped', async () => {
    const { workspace, env, socketPath } = await fixture()
    const serve = launch(['recorder', 'serve', '--workspace', workspace], env)
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 30))
    const result = await run(['recorder', 'stop', '--workspace', workspace], env)
    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout.trim())).toEqual({ stopped: true, outcome: 'stopped' })
    expect(await waitForExit(serve, EXIT_BUDGET_MS)).toBe(true)
    const pid = await markerPid(socketPath)
    expect(pid === undefined || !processAlive(pid)).toBe(true)
    expect(await socketAnswers(env, workspace)).toBe(false)
  }, 30_000)

  it('reports started:false when its own child leaves before it becomes ready', async () => {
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
