import { describe, expect, it, vi } from 'vitest'
import { dispatchMessage, isDispatchMode, nextHop, type DispatchDeps } from './dispatch-mode'

function deps(overrides: Partial<DispatchDeps> = {}): DispatchDeps & { submit: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> } {
  const submit = vi.fn(async () => ({ runId: 'run-new' }))
  const stop = vi.fn(() => true)
  return {
    submit,
    stop,
    liveRunId: () => 'run-live',
    steer: vi.fn(async () => ({ status: 'accepted' as const })),
    ...overrides
  } as never
}

// D2: the four dispatch modes are one decision, and each one keeps the rule it builds on:
// queue waits, steer uses the run's own evidence, restart never overtakes the run it replaces.

describe('D2: dispatch modes', () => {
  it('accepts the explicit modes plus auto', () => {
    expect(['auto', 'immediate', 'queue', 'steer', 'restart'].every(isDispatchMode)).toBe(true)
    expect(isDispatchMode('immediate ')).toBe(false)
    expect(isDispatchMode(undefined)).toBe(false)
  })

  // W32-A: auto asks the target first. An idle target starts now, a steerable live run takes the
  // text, and everything else waits in the queue — that is the whole send rule in one place.
  it('auto starts immediately when the target is idle', async () => {
    const d = deps({ targetIdle: () => true, liveRunId: () => undefined })
    await expect(dispatchMessage('auto', d)).resolves.toMatchObject({ status: 'submitted', runId: 'run-new', mode: 'auto' })
    expect(d.submit).toHaveBeenCalledWith('immediate')
    expect(d.steer).not.toHaveBeenCalled()
  })

  it('auto steers a running target only when native steer is available', async () => {
    const d = deps({ targetIdle: () => false, steerSupported: () => true })
    await expect(dispatchMessage('auto', d)).resolves.toMatchObject({ status: 'steered' })
    expect(d.steer).toHaveBeenCalledWith('run-live')
  })

  it('auto queues a running target that cannot steer', async () => {
    const d = deps({ targetIdle: () => false, steerSupported: () => false })
    await expect(dispatchMessage('auto', d)).resolves.toMatchObject({ status: 'submitted', mode: 'auto' })
    expect(d.submit).toHaveBeenCalledWith('queued')
    expect(d.steer).not.toHaveBeenCalled()
  })

  it('auto queues when the steer port reports it cannot take the text', async () => {
    const d = deps({
      targetIdle: () => false,
      steerSupported: () => true,
      steer: vi.fn(async () => ({ status: 'unavailable' as const, message: '统一对话暂不支持 Steer' }))
    })
    await expect(dispatchMessage('auto', d)).resolves.toMatchObject({ status: 'submitted', mode: 'auto' })
    expect(d.submit).toHaveBeenCalledWith('queued')
  })

  it('queues instead of stopping a run the caller does not own', async () => {
    const d = deps({ liveRunId: () => 'run-user', canStop: () => false })
    await expect(dispatchMessage('restart', d)).resolves.toMatchObject({ status: 'submitted', mode: 'restart' })
    expect(d.stop).not.toHaveBeenCalled()
  })

  it('stops the live run when it is in the caller chain and reports it', async () => {
    const d = deps({ liveRunId: () => 'run-b', canStop: () => true, stop: vi.fn(() => true) })
    await expect(dispatchMessage('restart', d)).resolves.toMatchObject({ status: 'stopped_and_queued', stoppedRunId: 'run-b' })
    expect(d.stop).toHaveBeenCalledWith('run-b')
  })

  it('counts one hop per forward', () => {
    expect(nextHop(0)).toBe(1)
    expect(nextHop(2)).toBe(3)
    expect(nextHop(undefined as unknown as number)).toBe(1)
  })

  it('immediate submits with the immediate claim', async () => {
    const d = deps()
    await expect(dispatchMessage('immediate', d)).resolves.toMatchObject({ status: 'submitted', runId: 'run-new', mode: 'immediate' })
    expect(d.submit).toHaveBeenCalledWith('immediate')
  })

  it('queue submits behind the live run', async () => {
    const d = deps()
    await expect(dispatchMessage('queue', d)).resolves.toMatchObject({ status: 'submitted', runId: 'run-new', mode: 'queue' })
    expect(d.submit).toHaveBeenCalledWith('queued')
  })

  it('steer delivers into the live run and reports its evidence', async () => {
    const d = deps()
    const result = await dispatchMessage('steer', d)
    expect(result).toMatchObject({ status: 'steered' })
    // The run's own steer result is passed through, so the caller can show what the Provider said.
    expect(result).toMatchObject({ steer: { status: 'accepted' } })
    expect(d.steer).toHaveBeenCalledWith('run-live')
    expect(d.submit).not.toHaveBeenCalled()
  })

  // D2: the live run's own answer travels back unchanged. Folding `restarted`, `unavailable` and
  // `unknown` into `rejected` turned "the message waits for the next turn" into a failure, and made
  // an unknown delivery look safe to retry.
  it('passes every steer result through verbatim, not just accepted', async () => {
    for (const steer of [
      { status: 'restarted' as const, message: '已中断当前轮；消息仍在本轮结束后的队列中' },
      { status: 'unavailable' as const, message: '当前 Provider 不支持原生插话' },
      { status: 'rejected' as const, message: '已结束' },
      { status: 'unknown' as const, message: 'Provider 回执未知' }
    ]) {
      const d = deps({ steer: vi.fn(async () => steer) })
      const result = await dispatchMessage('steer', d)
      expect(result).toEqual({ status: 'steered', steer })
      expect(d.submit).not.toHaveBeenCalled()
    }
  })

  it('keeps its own refusal when there is no live run to steer', async () => {
    const d = deps({ liveRunId: () => undefined })
    await expect(dispatchMessage('steer', d)).resolves.toEqual({
      status: 'rejected', reason: 'no_live_run', message: '当前没有可插话的运行'
    })
    expect(d.steer).not.toHaveBeenCalled()
  })

  it('restart stops the live run before it queues the replacement', async () => {
    const order: string[] = []
    const d = deps({
      stop: vi.fn((runId: string) => { order.push(`stop:${runId}`); return true }),
      submit: vi.fn(async (claimMode: string) => { order.push(`submit:${claimMode}`); return { runId: 'run-new' } })
    })
    await expect(dispatchMessage('restart', d)).resolves.toMatchObject({ status: 'stopped_and_queued', runId: 'run-new', stoppedRunId: 'run-live' })
    expect(order).toEqual(['stop:run-live', 'submit:queued'])
  })

  it('does not queue a replacement when the stop was refused', async () => {
    const d = deps({ stop: vi.fn(() => false) })
    await expect(dispatchMessage('restart', d)).resolves.toMatchObject({ status: 'rejected', reason: 'stop_rejected' })
    expect(d.submit).not.toHaveBeenCalled()
  })

  it('steer and restart need a live run', async () => {
    const d = deps({ liveRunId: () => undefined })
    await expect(dispatchMessage('steer', d)).resolves.toMatchObject({ status: 'rejected', reason: 'no_live_run' })
    await expect(dispatchMessage('restart', d)).resolves.toMatchObject({ status: 'rejected', reason: 'no_live_run' })
  })
})
