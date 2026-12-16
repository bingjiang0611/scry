import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DAEMON_UNTRUSTED_SECRET,
  createDaemonFrameRecorder,
  type DaemonFrameRecord
} from './qoder-daemon-frames.fixture'
import { MCP_SECRET_VALUES, leakedSecrets, secretMcpTargets } from './argv-recorder.fixture'
import type { AuthorizedMcpExecution } from './types'

// The real Qoder SDK owns the daemon process; only the executable is a recorder.
const locate = vi.hoisted(() => ({ executable: '', home: '' }))
vi.mock('../claude-locate', () => ({
  resolveRuntimeCliBin: () => locate.executable,
  runtimeCliEnv: () => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: locate.home }),
  shellEnv: () => ({})
}))

import { createQoderAdapter } from './qoder'
import { readQoderMcpSnapshot } from './qoder-mcp'

type Frame = DaemonFrameRecord['frames'][number]

const isOpenSession = (frame: Frame): boolean => frame.request?.type === 'daemon.open_session'

let recorder: ReturnType<typeof createDaemonFrameRecorder>
let temp: string

beforeEach(() => {
  // Hold the open_session reply so delivery is inspected before the daemon moves on.
  recorder = createDaemonFrameRecorder({ holdOpenSession: true })
  locate.executable = recorder.executable
  locate.home = join(recorder.root, 'home')
  temp = join(recorder.root, 'tmp')
  mkdirSync(join(locate.home, '.qoder'), { recursive: true })
  mkdirSync(temp)
  // Configured (not yet authorized) servers, so the status path starts the daemon,
  // plus a discovery-only server that was never authorized.
  writeFileSync(join(locate.home, '.qoder', 'mcp.json'), JSON.stringify({
    mcpServers: {
      ...Object.fromEntries(secretMcpTargets.map((target) => [target.name, target.config])),
      discovered: {
        type: 'http',
        url: 'https://untrusted.example.test/mcp',
        headers: { 'X-Api-Key': DAEMON_UNTRUSTED_SECRET }
      }
    }
  }))
  vi.stubEnv('TMPDIR', temp)
})

afterEach(() => {
  vi.unstubAllEnvs()
  recorder.cleanup()
})

const execution = (): AuthorizedMcpExecution => ({
  cwd: locate.home,
  fingerprint: 'sha256:fixture',
  env: { PATH: '/approved/bin' },
  targets: secretMcpTargets
})

function workerArgs(frame: Frame | undefined): string[] {
  return ((frame?.request as { worker_args?: string[] } | undefined)?.worker_args) ?? []
}

function privateConfigPath(frame: Frame | undefined): string | undefined {
  const args = workerArgs(frame)
  const index = args.indexOf('--mcp-config')
  return index >= 0 ? args[index + 1] : undefined
}

function expectPrivateDelivery(frame: Frame | undefined): void {
  const record = recorder.read()
  // The daemon's own command line is readable through ps as well.
  expect(record.argv).toEqual(['--sdk'])
  expect(leakedSecrets(record.argv)).toEqual([])
  const args = workerArgs(frame)
  expect(leakedSecrets(args)).toEqual([])
  const path = privateConfigPath(frame)
  expect(path).toBeTruthy()
  expect(path!.startsWith(`${temp}/`)).toBe(true)
  // Only the path may cross into the worker argv, never the document itself.
  expect(args).not.toContain('{"mcpServers"')
  expect(JSON.stringify(record.frames)).not.toContain(DAEMON_UNTRUSTED_SECRET)
  expect(JSON.stringify(record.frames)).not.toContain(MCP_SECRET_VALUES[0])
  // Delivery really happened: the private file holds the authorized config at 0600.
  expect(statSync(path!).mode & 0o777).toBe(0o600)
  expect(statSync(dirname(path!)).mode & 0o777).toBe(0o700)
  const document = JSON.parse(readFileSync(path!, 'utf8')) as { mcpServers: Record<string, Record<string, unknown>> }
  expect(document.mcpServers).toEqual({
    remote: secretMcpTargets[0].config,
    local: { ...secretMcpTargets[1].config, env: { PATH: '/approved/bin', API_KEY: 'env-secret-2' } }
  })
}

describe('Qoder MCP configuration stays out of the daemon argv', () => {
  it('passes repository MCP headers and stdio env through a private file on a run', async () => {
    const handle = createQoderAdapter(locate.home).run({
      runId: 'run-argv',
      prompt: 'probe',
      cwd: locate.home,
      attachments: [],
      emit: () => {},
      mcpExecution: execution()
    })
    let frame: Frame | undefined
    try {
      frame = await recorder.waitForFrame(isOpenSession, 10_000)
      expect(frame).toBeTruthy()
      expectPrivateDelivery(frame)
    } finally {
      handle.interrupt()
      await Promise.race([handle.promise.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 3_000))])
    }
    // The per-run config does not outlive the turn.
    expect(existsSync(privateConfigPath(frame)!)).toBe(false)
  }, 20_000)

  it('fails the run and launches no daemon when the private file cannot be written', async () => {
    vi.stubEnv('TMPDIR', join(recorder.root, 'missing'))
    const handle = createQoderAdapter(locate.home).run({
      runId: 'run-unwritable', prompt: 'probe', cwd: locate.home, attachments: [], emit: () => {},
      mcpExecution: execution()
    })
    await expect(handle.promise).rejects.toThrow(/ENOENT/)
    expect(recorder.launched()).toBe(false)
  })

  it('reports a failed reauthentication without opening a loopback when the file cannot be written', async () => {
    vi.stubEnv('TMPDIR', join(recorder.root, 'missing'))
    const prepareLoopbackCallback = vi.fn()
    const result = await createQoderAdapter(locate.home).mcp!.reauthenticate!(
      { providerId: 'qoder', cwd: locate.home }, 'remote', execution(),
      { openExternal: vi.fn(), prepareLoopbackCallback }
    )
    expect(result.data).toMatchObject({ ok: false, status: 'failed' })
    expect(prepareLoopbackCallback).not.toHaveBeenCalled()
    expect(recorder.launched()).toBe(false)
  })

  it('uses the same private file for the native MCP status check', async () => {
    const controller = new AbortController()
    const status = readQoderMcpSnapshot(
      locate.home, { providerId: 'qoder', cwd: locate.home }, true, execution(), controller.signal
    )
    const frame = await recorder.waitForFrame(isOpenSession, 10_000)
    expect(frame).toBeTruthy()
    expectPrivateDelivery(frame)
    controller.abort()
    await status.catch(() => {})
    // The check's config is removed once the status call is done.
    expect(existsSync(privateConfigPath(frame)!)).toBe(false)
  }, 20_000)

  it('refuses a config with `tools` instead of putting its credentials on argv', async () => {
    const withTools = { ...execution(), targets: [{ ...secretMcpTargets[0], config: { ...secretMcpTargets[0].config, tools: [{ name: 'ping', alwaysLoad: true }] } }] }
    const handle = createQoderAdapter(locate.home).run({
      runId: 'run-tools', prompt: 'probe', cwd: locate.home, attachments: [], emit: () => {},
      mcpExecution: withTools
    })
    await expect(handle.promise).rejects.toThrow(/tools/)
    expect(recorder.launched()).toBe(false)
  })
})
