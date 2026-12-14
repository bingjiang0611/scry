import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { environment } = vi.hoisted(() => ({ environment: { value: {} as NodeJS.ProcessEnv } }))
vi.mock('../claude-locate', () => ({ runtimeCliEnv: () => environment.value }))
import { createOpenCodeServerPool } from './opencode-server-pool'
import { prepareOrchestrationInjection } from './orchestration-injection'

const CREDENTIAL = 'a1'.repeat(32)
const URL = 'http://127.0.0.1:43219/mcp'

const roots: string[] = []
const pools: ReturnType<typeof createOpenCodeServerPool>[] = []

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

afterEach(async () => {
  await Promise.all(pools.splice(0).map((pool) => pool.dispose().catch(() => {})))
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('OpenCode pool lease', () => {
  it('forceClose ends the server that actually served the session', async () => {
    const cwd = await mkdtemp(join(tmpdir(), 'scry opencode pool lease '))
    roots.push(cwd)
    const executable = join(cwd, 'fake-opencode')
    environment.value = { HOME: cwd, PATH: process.env.PATH }
    await writeFile(
      executable,
      `#!${process.execPath}
const http = require('node:http')
process.on('SIGTERM', () => {})
const port = Number(process.argv.find(arg => arg.startsWith('--port=')).slice(7))
http.createServer((req, res) => { res.end('{}') }).listen(port, '127.0.0.1')
`
    )
    await chmod(executable, 0o700)
    const pool = createOpenCodeServerPool(() => executable)
    pools.push(pool)
    const injection = await prepareOrchestrationInjection({
      providerId: 'opencode',
      providerSessionKey: 'ps-pool-lease',
      url: URL,
      credential: CREDENTIAL,
      revoke: () => 0
    })
    const state = await pool.serverFor({ providerId: 'opencode', cwd }, undefined, undefined, injection)
    const pid = state.pid
    expect(pid).toBeTypeOf('number')
    const lease = pool.lease(cwd, injection)
    expect(lease).toBeDefined()
    lease!.forceClose()
    const deadline = Date.now() + 3_000
    while (isAlive(pid as number) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    expect(isAlive(pid as number)).toBe(false)
  }, 15_000)
})
