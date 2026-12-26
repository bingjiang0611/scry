import 'reflect-metadata'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanupTempDirs } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'
import type { BackgroundWork } from '../shared/background-work'

const fixture = vi.hoisted(() => ({
  active: [] as Array<{ context: { providerId: 'pi'; cwd: string; externalSessionId?: string }; work: BackgroundWork }>,
  stop: vi.fn(async (_context: unknown, _task: unknown) => ({ status: 'requested' as const, message: 'stopped' })),
  inspect: vi.fn(async (_context: unknown, _task: unknown) => ({ status: 'ok' as const, text: 'detail', truncated: false }))
}))

vi.mock('../main/providers/smoke', async (importOriginal) => {
  const real = await importOriginal<typeof import('../main/providers/smoke')>()
  return {
    ...real,
    createSmokeProviderAdapter: (providerId: Parameters<typeof real.createSmokeProviderAdapter>[0]) => {
      const adapter = real.createSmokeProviderAdapter(providerId)
      return providerId === 'pi' ? {
        ...adapter,
        backgroundSession: {
          read: async () => undefined,
          active: async () => fixture.active,
          stop: (context: unknown, task: unknown) => fixture.stop(context, task),
          inspect: (context: unknown, task: unknown) => fixture.inspect(context, task)
        }
      } : adapter
    }
  }
})

afterEach(() => {
  cleanupTempDirs()
  delete process.env.SCRY_ELECTRON_SMOKE_CONVERSATIONS
  fixture.active = []
  fixture.stop.mockReset()
  fixture.stop.mockImplementation(async (_context: unknown, _task: unknown) => ({ status: 'requested' as const, message: 'stopped' }))
  fixture.inspect.mockReset()
  fixture.inspect.mockImplementation(async (_context: unknown, _task: unknown) => ({ status: 'ok' as const, text: 'detail', truncated: false }))
})

describe('daemon background work in smoke conversation mode', () => {
  it('serves activeBackgroundWork and optional Rotom task ops when only Pi is registered', async () => {
    process.env.SCRY_ELECTRON_SMOKE_CONVERSATIONS = '1'
    const daemon = await startTestDaemon()
    try {
      const active = await daemon.localOp('backgroundWork', 'activeBackgroundWork', [])
      expect(active.error).toBeUndefined()
      expect(active.result).toEqual([])

      const rotomTarget = { providerId: 'rotom', sessionId: 'smoke-session', cwd: daemon.workspace, taskId: 'task-1' }
      const stopped = await daemon.request({ op: 'runControl', method: 'stopBackgroundTask', payload: rotomTarget })
      expect(stopped.error).toBeUndefined()
      expect(stopped.backgroundTask).toMatchObject({ status: 'rejected' })

      const inspected = await daemon.request({ op: 'runControl', method: 'inspectBackgroundTask', payload: rotomTarget })
      expect(inspected.error).toBeUndefined()
      expect(inspected.backgroundInspect).toMatchObject({ status: 'rejected' })
    } finally {
      await daemon.dispose()
    }
  }, 30_000)

  it('routes registered Provider task ops unchanged and does not swallow adapter failures', async () => {
    process.env.SCRY_ELECTRON_SMOKE_CONVERSATIONS = '1'
    const daemon = await startTestDaemon()
    try {
      const target = {
        providerId: 'pi',
        sessionId: 'native-pi',
        cwd: daemon.workspace,
        agentProfileId: 'pi:0123456789abcdef',
        taskId: 'task-pi',
        attemptId: 'attempt-1',
        childId: 'child-1',
        lines: 50
      }
      const stopped = await daemon.request({ op: 'runControl', method: 'stopBackgroundTask', payload: target })
      expect(stopped).toEqual({ backgroundTask: { status: 'requested', message: 'stopped' } })
      expect(fixture.stop).toHaveBeenCalledWith(
        { providerId: 'pi', cwd: daemon.workspace, externalSessionId: 'native-pi', agentProfileId: 'pi:0123456789abcdef' },
        { taskId: 'task-pi', attemptId: 'attempt-1', childId: 'child-1', lines: 50 }
      )

      const inspected = await daemon.request({ op: 'runControl', method: 'inspectBackgroundTask', payload: target })
      expect(inspected).toEqual({ backgroundInspect: { status: 'ok', text: 'detail', truncated: false } })
      expect(fixture.inspect).toHaveBeenCalledWith(
        { providerId: 'pi', cwd: daemon.workspace, externalSessionId: 'native-pi', agentProfileId: 'pi:0123456789abcdef' },
        { taskId: 'task-pi', attemptId: 'attempt-1', childId: 'child-1', lines: 50 }
      )

      fixture.stop.mockRejectedValueOnce(new Error('pi_stop_failed'))
      expect(await daemon.request({ op: 'runControl', method: 'stopBackgroundTask', payload: target }))
        .toEqual({ error: 'pi_stop_failed' })
      fixture.inspect.mockRejectedValueOnce(new Error('pi_inspect_failed'))
      expect(await daemon.request({ op: 'runControl', method: 'inspectBackgroundTask', payload: target }))
        .toEqual({ error: 'pi_inspect_failed' })
    } finally {
      await daemon.dispose()
    }
  }, 30_000)
})
