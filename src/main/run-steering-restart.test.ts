import { describe, expect, it, vi } from 'vitest'
import type { ActiveRun } from '../shared/trace'
import { steerObservedRun } from './run-steering'

const sessionId = 'native-1'
const request = (extra: Record<string, unknown> = {}) => ({
  runId: 'run-1', messageId: 'msg-1', providerId: 'claude', cwd: '/w',
  prompt: 'hello', attachments: [], expectedExternalSessionId: sessionId,
  ...extra
})

const state = {
  runId: 'run-1', providerId: 'claude', agentProfileId: undefined, cwd: '/w',
  externalSessionId: sessionId, done: false, providerSettled: false, stopState: undefined
} as unknown as ActiveRun

function lookup(steer: (input: { messageId: string; prompt: string; attachments: unknown[] }) => Promise<import('../shared/runtime').AgentSteerResult>) {
  return (runId: string) => (runId === 'run-1' ? { state, control: { steer } } : undefined)
}

describe('steerObservedRun reports only the native steer result', () => {
  it('does not perform the restart side effect itself', async () => {
    const steer = vi.fn(async () => ({ status: 'unavailable' as const, message: '没有原生 Steer' }))
    await expect(steerObservedRun(request({ restartWhenUnsupported: true }), lookup(steer)))
      .resolves.toEqual({ status: 'unavailable', message: '没有原生 Steer' })
    expect(steer).toHaveBeenCalledTimes(1)
  })

  it('returns accepted native steer unchanged', async () => {
    const steer = vi.fn(async () => ({ status: 'accepted' as const }))
    await expect(steerObservedRun(request({ restartWhenUnsupported: true }), lookup(steer)))
      .resolves.toEqual({ status: 'accepted' })
  })
})
