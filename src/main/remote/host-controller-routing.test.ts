import { describe, expect, it } from 'vitest'
import { parseRouting } from './host-controller-routing'
import { RemoteRunDenied } from './remote-run-policy'

function detail(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    cwd: '/work/repo', prompt: 'task', providerId: 'rotom', agentProfileId: 'rotom:default', ...overrides
  })
}

describe('parseRouting runtime transport allowlist', () => {
  it('accepts the canonical transport for Pi-compatible and non-Pi Providers', () => {
    expect(parseRouting(detail({ runtimeProvider: 'pi_rpc' }), 'local')).toMatchObject({
      providerId: 'rotom', agentProfileId: 'rotom:default', runtimeProvider: 'pi_rpc'
    })
    expect(parseRouting(detail({ providerId: 'pi', agentProfileId: 'pi:0123456789abcdef', runtimeProvider: 'pi_rpc' }), 'local'))
      .toMatchObject({ providerId: 'pi', runtimeProvider: 'pi_rpc' })
    expect(parseRouting(detail({ providerId: 'opencode', agentProfileId: undefined, runtimeProvider: 'opencode_server' }), 'local'))
      .toMatchObject({ providerId: 'opencode', runtimeProvider: 'opencode_server' })
  })

  it('rejects a mismatched or arbitrary runtimeProvider string', () => {
    for (const runtimeProvider of ['claude_sdk', 'arbitrary', '', 'x'.repeat(65)]) {
      expect(() => parseRouting(detail({ runtimeProvider }), 'local')).toThrow(RemoteRunDenied)
    }
    expect(() => parseRouting(detail({ runtimeProvider: 'claude_sdk' }), 'local'))
      .toThrow(expect.objectContaining({ reason: 'invalid_target' }))
    expect(() => parseRouting(detail({ providerId: 'unknown', runtimeProvider: 'pi_rpc' }), 'local'))
      .toThrow(expect.objectContaining({ reason: 'invalid_target' }))
  })
})
