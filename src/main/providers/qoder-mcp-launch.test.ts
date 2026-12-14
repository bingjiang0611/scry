import { readFile, rm, stat } from 'node:fs/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { ORCHESTRATION_SERVER_NAME, prepareOrchestrationInjection } from './orchestration-injection'
import { qoderMcpLaunch } from './qoder-launch'

const CREDENTIAL = 'b'.repeat(64)
const URL = 'http://127.0.0.1:43219/mcp'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('Qoder session endpoint launch', () => {
  it('carries the session server in the one 0600 --mcp-config file and keeps the bearer off argv', async () => {
    const injection = await prepareOrchestrationInjection({
      providerId: 'qoder',
      providerSessionKey: 'ps-qoder',
      url: URL,
      credential: CREDENTIAL,
      revoke: () => 1
    })
    const launch = qoderMcpLaunch(undefined, injection)
    const path = launch.options.extraArgs?.['mcp-config']

    // The file is written AND referenced by the launch option, so it cannot be an orphan.
    expect(path).toBeTruthy()
    expect((await stat(path!)).mode & 0o777).toBe(0o600)
    const document = JSON.parse(await readFile(path!, 'utf8')) as { mcpServers: Record<string, unknown> }
    const entry = document.mcpServers[ORCHESTRATION_SERVER_NAME] as Record<string, unknown>
    expect(JSON.stringify(entry)).toContain(CREDENTIAL)
    // Only the path reaches the CLI; the secret never appears in the launch options or argv.
    expect(JSON.stringify(launch.options)).not.toContain(CREDENTIAL)
    expect(process.argv.join(' ')).not.toContain(CREDENTIAL)

    launch.dispose()
    await expect(stat(path!)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('writes no file when the run consumes no injection and has no project MCP', () => {
    const launch = qoderMcpLaunch(undefined, undefined)
    expect(launch.options.extraArgs).toBeUndefined()
  })
})
