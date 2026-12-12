import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { once } from 'node:events'
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { environment } = vi.hoisted(() => ({ environment: { value: {} as NodeJS.ProcessEnv } }))
vi.mock('../claude-locate', () => ({ runtimeCliEnv: () => environment.value }))
import { OpenCodeServerManager } from './opencode-server'
import { openCodeServerFingerprint, withSessionEndpoint } from './opencode-orchestration'
import { prepareOrchestrationInjection } from './orchestration-injection'

const CREDENTIAL = 'a1'.repeat(32)
const URL = 'http://127.0.0.1:43219/mcp'

const roots: string[] = []
const children: ChildProcessWithoutNullStreams[] = []
const managers: OpenCodeServerManager[] = []

afterEach(async () => {
  await Promise.all(managers.splice(0).map((manager) => manager.close().catch(() => {})))
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
  }
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(): Promise<{ cwd: string; manager: OpenCodeServerManager; launch: string }> {
  const cwd = await mkdtemp(join(tmpdir(), 'scry opencode mcp argv '))
  roots.push(cwd)
  const executable = join(cwd, 'fake-opencode')
  const launch = join(cwd, 'launch.json')
  environment.value = { HOME: cwd, PATH: process.env.PATH }
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs')
const http = require('node:http')
process.on('SIGTERM', () => {})
const port = Number(process.argv.find(arg => arg.startsWith('--port=')).slice(7))
const configPath = process.env.OPENCODE_CONFIG
fs.writeFileSync(${JSON.stringify(launch)}, JSON.stringify({
  argv: process.argv.slice(2),
  configPath,
  mode: configPath ? fs.statSync(configPath).mode & 0o777 : null,
  config: configPath ? fs.readFileSync(configPath, 'utf8') : null
}))
http.createServer((req, res) => { res.end('{}') }).listen(port, '127.0.0.1')
`)
  await chmod(executable, 0o700)
  const manager = new OpenCodeServerManager(() => executable)
  managers.push(manager)
  return { cwd, manager, launch }
}

async function waitForLaunch(path: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error('the fake OpenCode server never recorded its launch')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('OpenCode session endpoint stays off the argv', () => {
  it('writes the session entry into the 0600 config and never into the command line', async () => {
    const { cwd, manager, launch } = await fixture()
    const injection = await prepareOrchestrationInjection({
      providerId: 'opencode',
      providerSessionKey: 'provider-a',
      url: URL,
      credential: CREDENTIAL,
      revoke: () => 0
    })
    const state = await manager.ensure(cwd, withSessionEndpoint(cwd, undefined, injection), undefined)
    children.push((state as typeof state & { process: ChildProcessWithoutNullStreams }).process)
    await waitForLaunch(launch)

    const recorded = JSON.parse(await readFile(launch, 'utf8')) as {
      argv: string[]
      configPath: string
      mode: number
      config: string
    }
    expect(recorded.argv.join(' ')).not.toContain(CREDENTIAL)
    expect(recorded.argv.join(' ')).not.toContain('scry_mcp')
    expect((await stat(recorded.configPath)).mode & 0o777).toBe(0o600)
    expect(recorded.mode).toBe(0o600)
    const document = JSON.parse(recorded.config) as { mcp: Record<string, Record<string, unknown>> }
    expect(document.mcp.scry_mcp).toMatchObject({ type: 'remote', url: URL })
    expect(JSON.stringify(document.mcp.scry_mcp)).toContain(CREDENTIAL)
  }, 20_000)

  it('keys a server per session so two credentials never share one start-up config', async () => {
    const first = await prepareOrchestrationInjection({
      providerId: 'opencode', providerSessionKey: 'provider-a', url: URL, credential: CREDENTIAL, revoke: () => 0
    })
    const second = await prepareOrchestrationInjection({
      providerId: 'opencode', providerSessionKey: 'provider-b', url: URL, credential: 'b2'.repeat(32), revoke: () => 0
    })

    expect(openCodeServerFingerprint(undefined, first)).not.toBe(openCodeServerFingerprint(undefined, second))
    expect(openCodeServerFingerprint(undefined, first)).toBe(openCodeServerFingerprint(undefined, first))
    expect(openCodeServerFingerprint(undefined, undefined)).toBe('none')
    expect(openCodeServerFingerprint(undefined, first)).not.toContain(CREDENTIAL)
  })
})
