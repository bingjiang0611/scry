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
  it('dispatches the approved original prompt into the target native session through the desktop lane', async () => {
    const spy = vi.spyOn(ProviderRegistry.prototype, 'run')
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const start = async (prompt: string) => {
        const id = (await daemon.localOp('conversation', 'create', [daemon.workspace])).result.id
        const preview = (await daemon.localOp('conversation', 'preview', [id, { providerId: 'codex' }])).result
        const response = await daemon.localOp('conversation', 'send', [{
          conversationId: id, providerId: 'codex', commandId: randomUUID(), prompt, selectedItems: [],
          expectedRevision: preview.revision, expectedContinuationKey: preview.target.continuationKey
        }])
        expect(response.error).toBeUndefined()
        return { id, runId: response.result.runId }
      }
      const y = await start('Y ready')
      await expect.poll(() => sink.getRun(y.runId)?.lifecycle, { timeout: 30_000 }).toBe('settled')
      const native = sink.getSession(y.id)?.catalog?.nativeSessionId
      expect(native).toBeTruthy()
      const x = await start('side chat hold X')
      const endpoint = await until(() => spy.mock.calls.find(([, req]) => req.prompt.includes('side chat hold X'))?.[1].orchestration, 20_000)
      expect(Boolean(endpoint)).toBe(true)
      const message = 'delivered only after desktop approval'
      const res = await fetch(endpoint!.url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + endpoint!.credential },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'scry_session_send',
          arguments: { sessionKey: y.id, message, clientRequestId: randomUUID() } } })
      })
      const body = await res.json() as { result: { content: { text: string }[] } }
      const pending = JSON.parse(body.result.content[0].text)
      expect(pending).toMatchObject({ status: 'awaiting_approval', requestId: expect.any(String) })
      expect(sink.getSession(y.id)?.lastRunId).toBe(y.runId)
      const input = { callerSessionKey: x.id, targetSessionKey: y.id, choice: 'session' }
      const decide = (requestId: string) => daemon.localOp('sessionMessaging', 'grantDecision', [{ ...input, requestId }])
      expect((await decide(randomUUID())).result).toMatchObject({ granted: false })
      expect(sink.getSession(y.id)?.lastRunId).toBe(y.runId)
      const decision = await decide(pending.requestId)
      expect(decision).toMatchObject({ result: { granted: true, grantId: expect.any(String) } })
      const runId = sink.getSession(y.id)!.lastRunId!
      expect(sink.getRun(runId)).toMatchObject({ origin: 'agent', hop: 1, grantId: decision.result.grantId })
      await expect.poll(() => {
        const run = sink.getRun(runId)
        return run?.lifecycle === 'failed'
          ? sink.listEvents().filter(event => event.runId === runId).map(event => [event.type, event.payload.reason, event.payload.evidence])
          : run?.lifecycle
      }, { timeout: 20_000 }).toBe('settled')
      const turn = spy.mock.calls.find(([, req]) => req.prompt === message)?.[1]
      expect(turn?.resume).toBe(native)
      await daemon.request({ op: 'stop', runId: x.runId })
      await expect.poll(() => sink.getSession(x.id)?.activeRunId, { timeout: 20_000 }).toBeNull()
    } finally {
      await daemon.dispose()
    }
  }, 60_000)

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
      expect(await until(() => runtime.runView(started.runId)?.done || undefined, 20_000)).toBe(true)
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
