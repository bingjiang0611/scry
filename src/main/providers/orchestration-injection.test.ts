import { mkdtemp, readdir, rm } from 'node:fs/promises'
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

  it('keeps the Qoder credential out of an eager write; the launch file is the only carrier', async () => {
    const directory = await root()
    const injection = await prepareOrchestrationInjection(input({ providerId: 'qoder', privateRoot: directory }))

    expect(INJECTION_TIER.qoder).toBe('private-file')
    // Nothing is written before a launch consumes the fragment, so a run that never
    // reaches qoderMcpLaunch cannot leave a 0600 file holding a live bearer behind.
    expect(injection.extraArgs()).toEqual({})
    expect(orchestrationConfigArg(injection)).toEqual({})
    expect(orchestrationEnvFor(injection)).toEqual({})
    expect(await readdir(directory)).toEqual([])
    const fragment = injection.configFragment() as { mcp: Record<string, Record<string, unknown>> }
    expect(JSON.stringify(fragment.mcp[ORCHESTRATION_SERVER_NAME])).toContain(CREDENTIAL)
  })

  it('revokes the credential once and writes no file of its own, even when disposed twice', async () => {
    const directory = await root()
    const revoke = vi.fn(() => 1)
    const injection = await prepareOrchestrationInjection(input({ providerId: 'qoder', privateRoot: directory, revoke }))

    await injection.dispose()
    await injection.dispose()

    expect(revoke).toHaveBeenCalledTimes(1)
    expect(await readdir(directory)).toEqual([])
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

  it('declares Rotom its own env injection rather than inheriting Pi implicitly', async () => {
    const injection = await prepareOrchestrationInjection(input({ providerId: 'rotom', providerSessionKey: 'rotom-session' }))
    expect(INJECTION_TIER.rotom).toBe('env')
    expect(injection.env()).toEqual({ SCRY_MCP_URL: URL, SCRY_MCP_TOKEN: CREDENTIAL, SCRY_MCP_GROUP: ORCHESTRATION_SERVER_NAME })
    expect(orchestrationEnvFor(injection)).toEqual(injection.env())
    expect(orchestrationConfigArg(injection)).toEqual({})
    await injection.dispose()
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
