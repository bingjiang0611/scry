import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcess } from 'node:child_process'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CANCELLED_WHILE_RUNNING, ScProcess } from './process'

function fakeChild(): ChildProcess {
  const child = new EventEmitter() as ChildProcess
  Object.assign(child, {
    pid: 41_001,
    exitCode: null,
    signalCode: null,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => true)
  })
  return child
}

describe('ScProcess deterministic cancellation', () => {
  afterEach(() => vi.useRealTimers())

  it('sends SIGTERM first, escalates after one second, and suppresses the command timeout', async () => {
    vi.useFakeTimers()
    const child = fakeChild()
    const signals: NodeJS.Signals[] = []
    const controller = new AbortController()
    const runner = new ScProcess(
      () => ({ PATH: '/usr/bin:/bin' }),
      {
        spawnProcess: (() => child) as never,
        signalProcess: (_child, signal) => signals.push(signal),
        processGroupAlive: () => true
      }
    )
    const running = runner.run('git', ['status'], '/', { timeout: 250, signal: controller.signal })
    let settled = false
    void running.then(() => { settled = true }, () => { settled = true })

    controller.abort()
    expect(signals).toEqual(['SIGTERM'])
    await vi.advanceTimersByTimeAsync(999)
    expect(signals).toEqual(['SIGTERM'])
    await vi.advanceTimersByTimeAsync(1)
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(signals).toEqual(['SIGTERM', 'SIGKILL'])
    expect(settled).toBe(false)

    child.emit('close', null)
    await expect(running).rejects.toMatchObject({
      message: CANCELLED_WHILE_RUNNING,
      interrupted: true,
      childClosed: true
    })
    expect(settled).toBe(true)
  })

  it('does not SIGKILL after the process group exits during the grace period', async () => {
    vi.useFakeTimers()
    const child = fakeChild()
    const signals: NodeJS.Signals[] = []
    let groupAlive = true
    const controller = new AbortController()
    const runner = new ScProcess(
      () => ({ PATH: '/usr/bin:/bin' }),
      {
        spawnProcess: (() => child) as never,
        signalProcess: (_child, signal) => signals.push(signal),
        processGroupAlive: () => groupAlive
      }
    )
    const running = runner.run('git', ['status'], '/', { timeout: 30_000, signal: controller.signal })

    controller.abort()
    groupAlive = false
    await vi.advanceTimersByTimeAsync(1_000)
    expect(signals).toEqual(['SIGTERM'])

    child.emit('close', 143)
    await expect(running).rejects.toMatchObject({ message: CANCELLED_WHILE_RUNNING })
  })

  it('never signals a group after the leader was reaped, and stops reading inherited pipes', async () => {
    vi.useFakeTimers()
    const child = fakeChild()
    const signals: NodeJS.Signals[] = []
    const controller = new AbortController()
    const runner = new ScProcess(
      () => ({ PATH: '/usr/bin:/bin' }),
      {
        spawnProcess: (() => child) as never,
        signalProcess: (_child, signal) => signals.push(signal),
        processGroupAlive: () => true
      }
    )
    const running = runner.run('git', ['status'], '/', { timeout: 30_000, signal: controller.signal })

    Object.assign(child, { exitCode: 0 })
    controller.abort()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(signals).toEqual([])
    expect(child.stdout?.destroyed).toBe(true)

    child.emit('close', 0)
    await expect(running).rejects.toMatchObject({ message: CANCELLED_WHILE_RUNNING, interrupted: true })
  })
})
