import { describe, expect, it } from 'vitest'
import { createSteerHandler } from './local-endpoint'

const RUN = 'run-steer-1'

function handler(result: { status: string; message: string }) {
  return createSteerHandler({
    runs: () => new Map([[RUN, {
      state: { runId: RUN, providerId: 'claude', cwd: '/w', externalSessionId: 'native-1', items: [], done: false },
      control: { steer: async () => result }
    }]]),
    requestRunStop: () => true
  } as never)
}

const payload = {
  runId: RUN, messageId: 'm1', prompt: 'p', attachments: [],
  expectedExternalSessionId: 'native-1', providerId: 'claude', cwd: '/w'
}

/**
 * D2: the daemon reports the live run's own steer answer. `restarted` means the message waits for the
 * next turn and `unknown` means it may have been delivered — neither is a failure, and calling them
 * one invites a duplicate send.
 */
describe('daemon steer keeps the run own answer', () => {
  for (const result of [
    { status: 'restarted', message: '已中断当前轮；消息仍在本轮结束后的队列中' },
    { status: 'unavailable', message: '当前 Provider 不支持原生插话' },
    { status: 'unknown', message: 'Provider 回执未知' }
  ]) {
    it(`passes ${result.status} through unchanged`, async () => {
      await expect(handler(result)(payload)).resolves.toEqual(result)
    })
  }

  it('reports its own refusal when no run is named', async () => {
    await expect(handler({ status: 'accepted', message: '' })({ messageId: 'm1', prompt: 'p', attachments: [] }))
      .resolves.toEqual({ status: 'rejected', message: '当前没有可插话的运行' })
  })
})
