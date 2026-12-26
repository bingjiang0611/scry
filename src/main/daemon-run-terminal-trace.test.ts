import 'reflect-metadata'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { TraceEvent } from '../shared/trace'
import type { TraceBatch } from './trace-output'
import { cleanupTempDirs } from '../daemon/host-process.fixtures'
import { startTestDaemon } from '../daemon/host-process.harness'
import { DaemonRunTransport } from './daemon-run-transport'
import { DaemonRunRuntime } from './daemon-run-runtime'
import { createDaemonRunSurface } from './bootstrap/daemon-run-surface'
import { startDaemonRunEvents } from './daemon-run-events'
import * as archive from './bootstrap/archive'

afterEach(cleanupTempDirs)

async function until<T>(read: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = read()
    if (value !== undefined || Date.now() >= deadline) return value
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('daemon run trace after the run settles', () => {
  it('keeps the App run active when its first trace snapshot lands before the terminal archive', async () => {
    const daemon = await startTestDaemon()
    const persist = archive.persistTerminalProgress
    let reachedPersist!: () => void
    let resume!: () => void
    const beforePersist = new Promise<void>((resolve) => { reachedPersist = resolve })
    const released = new Promise<void>((resolve) => { resume = resolve })
    // Hold the actual write until the App has read the Provider result from the live registry.
    const gate = vi.spyOn(archive, 'persistTerminalProgress').mockImplementationOnce(async (args) => {
      reachedPersist()
      await released
      await persist(args)
    })
    const transport = new DaemonRunTransport(async (request) => {
      const query = request.query as Record<string, unknown> | undefined
      if (request.op === 'desktop' && query?.kind === 'trace') await beforePersist
      return daemon.request(request)
    })
    const notices: string[] = []
    const runtime = new DaemonRunRuntime({
      transport,
      send: (channel) => { notices.push(channel) }
    })
    const surface = createDaemonRunSurface({ transport, runtime, currentCwd: () => daemon.workspace })
    const events = startDaemonRunEvents({ transport, runtime, send: () => undefined })
    try {
      const run = await surface.start({ prompt: 'terminal trace', providerId: 'codex', cwd: daemon.workspace, commandId: randomUUID() })
      const resultId = `${run.runId}:result`
      const pending = await until(() => {
        const view = runtime.runView(run.runId)
        return view?.items.some((item) => item.id === resultId) ? view : undefined
      }, 10_000)
      const active = await surface.activeRuns()
      const earlyDone = notices.includes('agent:turnDone')
      resume()
      expect(await until(() => notices.includes('agent:turnDone') ? true : undefined, 10_000)).toBe(true)
      expect(pending).toMatchObject({ done: false, providerSettled: true, localFinalizing: true })
      expect(active).toContainEqual(expect.objectContaining({ runId: run.runId }))
      expect(earlyDone).toBe(false)
      expect(runtime.runView(run.runId)?.done).toBe(true)
      expect(await surface.activeRuns()).toEqual([])
      const history = await daemon.request({ op: 'desktop', query: {
        kind: 'history', context: { cwd: daemon.workspace, providerId: 'codex', externalSessionId: `smoke-session-${run.runId}` }
      } })
      expect(history.desktop?.history?.turns).toContainEqual(expect.objectContaining({
        runId: run.runId, items: expect.arrayContaining([expect.objectContaining({ id: resultId })])
      }))
    } finally {
      reachedPersist()
      resume()
      gate.mockRestore()
      events.dispose()
      runtime.dispose()
      await daemon.dispose()
    }
  }, 60_000)

  it('delivers every event the run wrote, through its final result, when the App reads after finalization', async () => {
    const daemon = await startTestDaemon()
    const transport = new DaemonRunTransport(async (request) => {
      const query = request.query as Record<string, unknown> | undefined
      if (request.op === 'desktop' && query?.kind === 'trace') await new Promise((resolve) => setTimeout(resolve, 250))
      return await daemon.request(request)
    })
    const delivered: TraceEvent[] = []
    const runtime = new DaemonRunRuntime({
      transport,
      send: (channel, payload) => { if (channel === 'agent:trace') delivered.push(...(payload as TraceBatch).events) }
    })
    const surface = createDaemonRunSurface({ transport, runtime, currentCwd: () => daemon.workspace })
    const events = startDaemonRunEvents({ transport, runtime, send: () => undefined })
    try {
      const run = await surface.start({ prompt: 'terminal trace', providerId: 'codex', cwd: daemon.workspace, commandId: randomUUID() })
      expect(await until(() => runtime.runView(run.runId)?.done === true ? true : undefined, 10_000)).toBe(true)

      const history = await daemon.request({ op: 'desktop', query: {
        kind: 'history', context: { cwd: daemon.workspace, providerId: 'codex', externalSessionId: `smoke-session-${run.runId}` }
      } })
      const turn = (history.desktop?.history?.turns as Array<{ runId: string; items: TraceEvent[] }> | undefined)?.find((item) => item.runId === run.runId)
      const written = turn?.items.map((event) => event.id) ?? []
      expect(written).toContain(`${run.runId}:result`)

      const mine = () => delivered.filter((event) => event.runId === run.runId)
      await expect.poll(() => mine().map((event) => event.id), { timeout: 2_000 }).toEqual(written)
      expect(mine().find((event) => event.kind === 'harness' && event.stage === 'result')).toMatchObject({ tokensIn: 12, tokensOut: 4 })

      const context = { cwd: daemon.workspace, providerId: 'codex', externalSessionId: `smoke-session-${run.runId}` }
      const query = { kind: 'trace', context, runId: run.runId }
      await expect.poll(async () => (await daemon.request({ op: 'desktop', query })).desktop?.run, { timeout: 5_000 })
        .toBeNull()
      await expect(daemon.request({ op: 'desktop', query: { ...query, settledTail: true } }))
        .resolves.toEqual({ error: 'invalid_request' })
      const archive = await transport.archivedRunTrace({ context, runId: run.runId })
      expect(archive?.items.map((event) => event.id)).toEqual(written)
    } finally {
      events.dispose()
      runtime.dispose()
      await daemon.dispose()
    }
  }, 60_000)
})
