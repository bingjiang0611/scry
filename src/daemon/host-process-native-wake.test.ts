import 'reflect-metadata'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { resolveBoundNativeSession } from '../host-runtime/orchestration/provider-session-records'
import { createPiAdapter } from '../main/providers/pi'
import { withProbeFixture } from '../main/providers/pi-rpc.fixture'
import { ProviderRegistry } from '../main/providers/registry'
import type { ProviderAdapter } from '../main/providers/types'
import { cleanupTempDirs } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'
import { setDaemonInjectionService } from './mcp/injection-service'

const fixture = vi.hoisted(() => ({ adapter: undefined as ProviderAdapter | undefined }))

vi.mock('../main/providers/smoke', async (importOriginal) => {
  const original = await importOriginal<typeof import('../main/providers/smoke')>()
  return {
    ...original,
    createSmokeProviderAdapter: (id: Parameters<typeof original.createSmokeProviderAdapter>[0]) => {
      if (id !== 'pi') return original.createSmokeProviderAdapter(id)
      if (!fixture.adapter) throw new Error('Pi RPC fixture missing')
      return fixture.adapter
    }
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  setDaemonInjectionService(undefined)
  fixture.adapter = undefined
  cleanupTempDirs()
})

it('routes a native Pi completion to its original ledger run and resumes its bound session once', async () => {
  vi.stubEnv('SCRY_ELECTRON_SMOKE_CONVERSATIONS', '1')
  await withProbeFixture(async (profile, cwd) => {
    const adapter = createPiAdapter({
      listProfiles: async () => [profile],
      resolveProfile: async (id) => id === profile.id ? profile : undefined
    })
    fixture.adapter = adapter
    const daemon = await startTestDaemon()
    // The controlled RPC child has no MCP extension. Session binding and delivery use the real host.
    setDaemonInjectionService(undefined)
    const { sink, hooks } = daemon.host.orchestrationAuthority!
    const report = hooks.wakeBackground
    const reports = vi.fn(report!)
    const runs = vi.spyOn(ProviderRegistry.prototype, 'run')
    try {
      expect(report).toBeTypeOf('function')
      hooks.wakeBackground = reports
      const detail = JSON.stringify({
        providerId: 'pi', agentProfileId: profile.id, cwd: daemon.workspace,
        permissionMode: 'full_access', prompt: 'background-child'
      })
      const submission = await daemon.request({ op: 'submit', intentId: randomUUID(), detail })
      expect(submission.error).toBeUndefined()
      const runId = submission.runId as string
      await expect.poll(() => {
        const run = sink.getRun(runId)
        return run?.lifecycle === 'failed' ? sink.listEvents().filter((e) => e.runId === runId && e.type === 'run.failed')
          .map((e) => e.payload.reason) : run?.lifecycle
      }, { timeout: 15_000 }).toBe('settled')
      const run = sink.getRun(runId)!
      const first = runs.mock.calls[0]![1]
      expect(first.runId).not.toBe(runId)
      expect(run.appRunId).toBe(first.runId)
      expect(sink.getRun(first.runId)).toBeUndefined()
      expect(first.onBackgroundWake).toBeTypeOf('function')
      expect(run.sessionKey).toBeTruthy()
      expect(sink.getSession(run.sessionKey!)?.conversationId).toBeNull()
      const bound = resolveBoundNativeSession(sink.handle.db, run.sessionKey!)
      expect(bound).toEqual({ provider: 'pi', profile: profile.id, cwd: daemon.workspace, nativeSessionId: 'fixture-session' })
      const release = spawnSync('/bin/sh', ['-c', 'printf "%s\\n" host-only > "$1"', 'release-child',
        join(cwd, 'release-child')], { timeout: 2_000 })
      expect(release.error).toBeUndefined()
      expect(release.status).toBe(0)
      await expect.poll(() => reports.mock.calls.length, { timeout: 8_000 }).toBe(1)
      const notified = reports.mock.calls[0]![0]
      const wakes = () => sink.handle.db.prepare(
        "SELECT run_id AS runId, parent_run_id AS parentRunId, lifecycle FROM orch_p_run WHERE intent_command_id LIKE 'agent-wake:background:%'"
      ).all() as Array<{ runId: string; parentRunId: string; lifecycle: string }>
      expect(notified).toMatchObject({ runId, reason: 'terminal', taskIds: ['child-1'] })
      await expect.poll(() => wakes()[0]?.lifecycle, { timeout: 8_000 }).toMatch(/^(failed|settled|cancelled)$/)
      expect(wakes()).toMatchObject([{ parentRunId: runId, lifecycle: 'settled' }])
      const wrong = { taskIds: ['not-this-task'], reason: 'terminal' as const }
      first.onBackgroundWake!({ ...wrong, sessionId: 'different-session', cwd: daemon.workspace })
      first.onBackgroundWake!({ ...wrong, sessionId: 'fixture-session', cwd: join(daemon.workspace, 'other') })
      expect(reports).toHaveBeenCalledTimes(1)
      first.onBackgroundWake!({ taskIds: ['child-1'], reason: 'terminal', sessionId: 'fixture-session', cwd: daemon.workspace })
      expect(wakes()).toHaveLength(1)
      expect(runs.mock.calls.length).toBe(2)
      const [provider, wake] = runs.mock.calls[1]!
      expect(provider).toBe('pi')
      expect(wake.resume).toBe(bound?.nativeSessionId)
      expect(wake.agentProfileId).toBe(profile.id)
      expect(wake.cwd).toBe(daemon.workspace)
      expect(wake.permissionMode).toBe('full_access')
      expect(wake.prompt).toContain('child-1')
      const transcript = readFileSync(join(daemon.workspace, 'fixture-session.jsonl'), 'utf8')
        .trim().split('\n').map(line => JSON.parse(line))
      expect(transcript.filter(row => row.message?.role === 'user').map(row => row.message.content))
        .toEqual(['background-child', wake.prompt])
    } finally {
      hooks.wakeBackground = report
      await daemon.dispose()
      await adapter.dispose?.()
    }
  })
}, 45_000)
