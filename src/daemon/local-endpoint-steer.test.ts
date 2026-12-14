import { describe, expect, it, vi } from 'vitest'
import { createSteerHandler } from './local-endpoint'

const RUN = 'run-steer-1'

function fixture(result: { status: string; message?: string }, stop = true) {
  const submitSync = vi.fn((_input: { detail: string }) => ({ runId: 'run-queued', status: 'recorded' as const, seq: 1 }))
  const requestRunStop = vi.fn(() => stop)
  const pumpOrchestration = vi.fn()
  const handler = createSteerHandler({
    runs: () => new Map([[RUN, {
      state: { runId: RUN, providerId: 'claude', cwd: '/w', externalSessionId: 'native-1', items: [], done: false },
      control: { steer: async () => result }
    }]]),
    requestRunStop,
    pumpOrchestration,
    getOrchestrationAuthority: () => ({ submitSync })
  } as never)
  return { handler, submitSync, requestRunStop, pumpOrchestration }
}

const payload = {
  runId: RUN, messageId: 'm1', prompt: 'p', attachments: [],
  expectedExternalSessionId: 'native-1', providerId: 'claude', cwd: '/w'
}

describe('D2: daemon steer restart uses the dispatch decision', () => {
  it('passes through a Provider answer when no restart was requested', async () => {
    const f = fixture({ status: 'unavailable', message: '当前 Provider 不支持原生插话' })
    await expect(f.handler(payload)).resolves.toEqual({ status: 'unavailable', message: '当前 Provider 不支持原生插话' })
    expect(f.submitSync).not.toHaveBeenCalled()
    expect(f.requestRunStop).not.toHaveBeenCalled()
  })

  it('queues the message through restart mode before reporting restarted', async () => {
    const f = fixture({ status: 'unavailable', message: '当前 Provider 不支持原生插话' })
    await expect(f.handler({ ...payload, restartWhenUnsupported: true })).resolves.toEqual({
      status: 'restarted', message: expect.stringContaining('队列')
    })
    expect(f.requestRunStop).toHaveBeenCalledWith(RUN)
    expect(f.submitSync).toHaveBeenCalledWith(expect.objectContaining({
      grantScope: 'local', scopedIntentId: 'local-restart:m1', claimMode: 'queued'
    }))
    const submitted = f.submitSync.mock.calls[0]?.[0]
    expect(submitted).toBeDefined()
    expect(JSON.parse(submitted!.detail)).toMatchObject({
      cwd: '/w', providerId: 'claude', prompt: 'p', resume: 'native-1'
    })
    expect(f.pumpOrchestration).toHaveBeenCalledTimes(1)
  })

  it('keeps the Provider refusal when stop is rejected', async () => {
    const f = fixture({ status: 'unavailable', message: '当前 Provider 不支持原生插话' }, false)
    await expect(f.handler({ ...payload, restartWhenUnsupported: true })).resolves.toEqual({
      status: 'unavailable', message: '当前 Provider 不支持原生插话'
    })
    expect(f.submitSync).not.toHaveBeenCalled()
  })

  it('reports its own refusal when no run is named', async () => {
    const f = fixture({ status: 'accepted' })
    await expect(f.handler({ messageId: 'm1', prompt: 'p', attachments: [] }))
      .resolves.toEqual({ status: 'rejected', message: '当前没有可插话的运行' })
  })
})
