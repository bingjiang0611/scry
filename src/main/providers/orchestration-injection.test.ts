import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  INJECTION_TIER,
  ORCHESTRATION_SERVER_NAME,
  orchestrationConfigArg,
  orchestrationEnvFor,
  prepareOrchestrationInjection,
  type PrepareOrchestrationInjectionInput
} from './orchestration-injection'

const roots: string[] = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function root(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'scry-injection-'))
  roots.push(directory)
  return directory
}

const CREDENTIAL = 'a'.repeat(64)
const URL = 'http://127.0.0.1:43219/mcp'

function input(overrides: Partial<PrepareOrchestrationInjectionInput> = {}): PrepareOrchestrationInjectionInput {
  return {
    providerId: 'codex',
    providerSessionKey: 'provider-a',
    url: URL,
    credential: CREDENTIAL,
    revoke: vi.fn(() => 1),
    ...overrides
  }
}

describe('orchestration injection', () => {
  it('keeps the credential in memory for Codex and hands it over as a thread header', async () => {
    const injection = await prepareOrchestrationInjection(input())
    const config = injection.serverConfig()[ORCHESTRATION_SERVER_NAME] as Record<string, unknown>

    expect(INJECTION_TIER.codex).toBe('in-memory')
    expect(injection.tier).toBe('in-memory')
    expect(config.url).toBe(URL)
    expect(config.http_headers).toEqual({ Authorization: `Bearer ${CREDENTIAL}` })
    expect(Object.keys(injection.env())).toHaveLength(3)
    expect(orchestrationEnvFor(injection)).toEqual({})
    expect(orchestrationConfigArg(injection)).toEqual({})
    expect(() => injection.serverConfig()).not.toThrow()
  })

  it('writes a 0600 file for Qoder and puts only its path on the command line', async () => {
    const directory = await root()
    const injection = await prepareOrchestrationInjection(input({ providerId: 'qoder', privateRoot: directory }))
    const extraArgs = injection.extraArgs()
    const path = extraArgs['mcp-config']

    expect(INJECTION_TIER.qoder).toBe('private-file')
    expect(path.startsWith(directory)).toBe(true)
    expect(JSON.stringify(extraArgs)).not.toContain(CREDENTIAL)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    const document = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    expect(JSON.stringify(document)).toContain(CREDENTIAL)
    expect(orchestrationConfigArg(injection)).toEqual(extraArgs)
    expect(orchestrationEnvFor(injection)).toEqual({})
  })

  it('deletes the private file and revokes the credential once, even when disposed twice', async () => {
    const directory = await root()
    const revoke = vi.fn(() => 1)
    const injection = await prepareOrchestrationInjection(input({ providerId: 'qoder', privateRoot: directory, revoke }))
    const path = injection.extraArgs()['mcp-config']

    await injection.dispose()
    await injection.dispose()

    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(revoke).toHaveBeenCalledTimes(1)
  })

  it('uses the env tier for Pi and never a file or an argument', async () => {
    const injection = await prepareOrchestrationInjection(input({ providerId: 'pi' }))
    const env = injection.env()

    expect(INJECTION_TIER.pi).toBe('env')
    expect(env.SCRY_MCP_URL).toBe(URL)
    expect(env.SCRY_MCP_TOKEN).toBe(CREDENTIAL)
    expect(orchestrationEnvFor(injection)).toEqual(env)
    expect(orchestrationConfigArg(injection)).toEqual({})
    expect(injection.extraArgs()).toEqual({})
  })

  it('gives OpenCode a config fragment for its own 0600 file, not a second file of ours', async () => {
    const injection = await prepareOrchestrationInjection(input({ providerId: 'opencode' }))
    const fragment = injection.configFragment() as { mcp: Record<string, Record<string, unknown>> }

    expect(INJECTION_TIER.opencode).toBe('private-file')
    expect(fragment.mcp[ORCHESTRATION_SERVER_NAME]).toMatchObject({ type: 'http', url: URL })
    expect(injection.extraArgs()).toEqual({})
  })

  it('serves Antigravity from memory as an ACP session server entry', async () => {
    const injection = await prepareOrchestrationInjection(input({ providerId: 'antigravity' }))
    const fragment = injection.configFragment() as { mcp: Record<string, Record<string, unknown>> }

    expect(INJECTION_TIER.antigravity).toBe('in-memory')
    expect(fragment.mcp[ORCHESTRATION_SERVER_NAME].headers).toEqual({ Authorization: `Bearer ${CREDENTIAL}` })
  })

  it('refuses a non-loopback URL or an empty credential instead of injecting one', async () => {
    await expect(prepareOrchestrationInjection(input({ url: 'http://10.0.0.2:1/mcp' }))).rejects.toThrow(/loopback/)
    await expect(prepareOrchestrationInjection(input({ credential: '' }))).rejects.toThrow(/credential/)
  })
})
