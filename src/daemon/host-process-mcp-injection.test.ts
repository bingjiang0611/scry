import 'reflect-metadata'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { cleanupTempDirs } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'
import { DaemonRunTransport } from '../main/daemon-run-transport'
import { DaemonRunRuntime } from '../main/daemon-run-runtime'
import { startDaemonRunEvents } from '../main/daemon-run-events'
import { createDaemonRunSurface } from '../main/bootstrap/daemon-run-surface'
import { ProviderRegistry } from '../main/providers/registry'
import { setDaemonInjectionService } from './mcp/injection-service'
import { MCP_SERVER_NAME } from './mcp/base-server'
import type { ProviderRunRequest } from '../main/providers/types'

afterEach(() => {
  cleanupTempDirs()
  vi.restoreAllMocks()
  setDaemonInjectionService(undefined)
})

async function until<T>(read: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined || Date.now() >= deadline) return value
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/**
 * The daemon's run entry, not a stub: a real `createDaemonHostProcess` serves one Codex run, and
 * the assertion is on the `ProviderRunRequest` the registry was actually asked to dispatch. The
 * endpoint is started by the daemon entry itself; the run must carry it into the Provider.
 */
describe('a daemon Codex run carries its session tools', () => {
  it('hands the Provider the injection the daemon started', async () => {
    const spy = vi.spyOn(ProviderRegistry.prototype, 'run')
    const daemon = await startTestDaemon()
    const transport = new DaemonRunTransport((request) => daemon.request(request))
    const runtime = new DaemonRunRuntime({ transport, send: () => undefined })
    const events = startDaemonRunEvents({ transport, runtime, send: () => undefined, waitMs: 500 })
    const surface = createDaemonRunSurface({ transport, runtime, currentCwd: () => daemon.workspace })
    try {
      const started = await surface.start({
        prompt: `injection probe ${randomUUID().slice(0, 8)}`,
        providerId: 'codex',
        cwd: daemon.workspace,
        commandId: randomUUID()
      })
      const request = await until(
        () => spy.mock.calls.find(([, input]) => input.runId === started.runId)?.[1],
        20_000
      )
      expect(request, 'the run never reached the Provider').toBeDefined()
      expect(request!.orchestration?.serverName).toBe(MCP_SERVER_NAME)
      expect(request!.orchestration?.tier).toBe('in-memory')
      expect(request!.orchestration?.url).toMatch(/^http:\/\/127\.0\.0\.1:/)
    } finally {
      events.dispose()
      runtime.dispose()
      await daemon.dispose()
    }
  }, 60_000)

  it('still completes the run when the endpoint is off', async () => {
    const spy = vi.spyOn(ProviderRegistry.prototype, 'run')
    const daemon = await startTestDaemon()
    // The base is off: the run path must not depend on it.
    setDaemonInjectionService(undefined)
    const transport = new DaemonRunTransport((request) => daemon.request(request))
    const runtime = new DaemonRunRuntime({ transport, send: () => undefined })
    const events = startDaemonRunEvents({ transport, runtime, send: () => undefined, waitMs: 500 })
    const surface = createDaemonRunSurface({ transport, runtime, currentCwd: () => daemon.workspace })
    try {
      const started = await surface.start({
        prompt: `no-tools probe ${randomUUID().slice(0, 8)}`,
        providerId: 'codex',
        cwd: daemon.workspace,
        commandId: randomUUID()
      })
      const request: ProviderRunRequest | undefined = await until(
        () => spy.mock.calls.find(([, input]) => input.runId === started.runId)?.[1],
        20_000
      )
      expect(request, 'the run never reached the Provider').toBeDefined()
      expect(request!.orchestration).toBeUndefined()
      const done = await until(() => runtime.runView(started.runId)?.done === true ? true : undefined, 20_000)
      expect(done, 'the run did not complete without the endpoint').toBe(true)
    } finally {
      events.dispose()
      runtime.dispose()
      await daemon.dispose()
    }
  }, 60_000)
})
