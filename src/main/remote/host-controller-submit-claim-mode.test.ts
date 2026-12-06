import { describe, expect, it, vi } from 'vitest'
import { submitIntent, type SubmitDeps } from './host-controller-submit'

// A queue claim is a promise about dispatch order. A managed conversation is a session like any
// other, so the mode the App states has to reach the authority here too; dropping it made the claim
// arrive as an immediate dispatch and be refused as `session_run_active`.
function deps(submitSync: (input: unknown) => unknown) {
  const gatewaySubmit = vi.fn()
  const pump = vi.fn()
  const value = {
    authorizeDevice: vi.fn(),
    ledger: {} as SubmitDeps['ledger'],
    gateway: { grantScope: () => 'remote', submitIntent: gatewaySubmit } as unknown as SubmitDeps['gateway'],
    dispatcher: { pump } as unknown as SubmitDeps['dispatcher'],
    // An attachment-free intent never needs the store; the peer stamp is what the reference check reads.
    scopedIntentId: ((_peer: string, intentId: string) => intentId) as SubmitDeps['scopedIntentId'],
    orchestration: {
      submitSync,
      compensateSubmitFailure: vi.fn()
    } as unknown as SubmitDeps['orchestration']
  } satisfies SubmitDeps
  return { deps: value, gatewaySubmit, pump }
}

describe('submitIntent claim mode', () => {
  it('records a queue claim as queued instead of an immediate dispatch', () => {
    const submitSync = vi.fn((_input: unknown) => ({ runId: 'run-1', status: 'recorded' as const, seq: 1 }))
    const { deps: value } = deps(submitSync)
    expect(submitIntent(value, 'peer', { intentId: 'intent-1', mode: 'queue' }).runId).toBe('run-1')
    expect(submitSync.mock.calls[0]?.[0]).toMatchObject({ claimMode: 'queued' })
  })

  it('states no claim when the App sent no mode, so the authority keeps its own default', () => {
    const submitSync = vi.fn((_input: unknown) => ({ runId: 'run-1', status: 'recorded' as const, seq: 1 }))
    const { deps: value } = deps(submitSync)
    submitIntent(value, 'peer', { intentId: 'intent-1' })
    expect(submitSync.mock.calls[0]?.[0]).not.toHaveProperty('claimMode')
  })

  it('refuses a mode it does not know rather than guessing one', () => {
    const submitSync = vi.fn((_input: unknown) => undefined)
    const { deps: value } = deps(submitSync)
    expect(() => submitIntent(value, 'peer', { intentId: 'intent-1', mode: 'later' as 'queue' }))
      .toThrow('invalid_claim_mode')
    expect(submitSync).not.toHaveBeenCalled()
  })
})