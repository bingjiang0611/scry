import { describe, expect, it, vi } from 'vitest'
import { checkpointLocalOps } from './checkpoints'

const ops = (rollback: (input: unknown) => unknown) =>
  checkpointLocalOps({ checkpoints: { rollback } } as never)['agent:rollbackRun']

// D5: the op only validates the request; the service decides which worktrees may be reset.

describe('checkpoint rollback op', () => {
  it('forwards a run id and reason', async () => {
    const rollback = vi.fn(async () => ({ status: 'restored', ref: 'r', tree: 't' }))
    const result = await ops(rollback)({ runId: 'run-1', reason: 'user' }) as { status: string }
    expect(result.status).toBe('restored')
    expect(rollback).toHaveBeenCalledWith({ runId: 'run-1', reason: 'user' })
  })

  it('refuses an id that could name another ref or a missing service', async () => {
    const rollback = vi.fn()
    await expect(ops(rollback)({ runId: '../heads/main' })).rejects.toThrow('invalid_run_id')
    await expect(ops(rollback)({})).rejects.toThrow('invalid_run_id')
    await expect(checkpointLocalOps({} as never)['agent:rollbackRun']({ runId: 'run-1' }))
      .rejects.toThrow('checkpoint_unavailable')
    expect(rollback).not.toHaveBeenCalled()
  })
})

// G6/D5: the App's own channel forwards the renderer's arguments unchanged, so a channel that takes
// one run id answers a bare id as well as an object. Only the object shape worked, which made every
// rewind and every checkpoint read fail with `invalid_run_id` against a real daemon.
describe('checkpoint ops take the argument the App really sends', () => {
  it('accepts a bare run id on all three ops', async () => {
    const hasCheckpoint = vi.fn(() => ({ available: true as const }))
    const rollback = vi.fn(async () => ({ status: 'restored', ref: 'r', tree: 't' }))
    const rewind = vi.fn(async () => ({ status: 'rewound' as const }))
    const group = checkpointLocalOps({ checkpoints: { hasCheckpoint, rollback, rewind } } as never)
    await expect(group['agent:runCheckpoint']('run-1')).resolves.toEqual({ available: true })
    await expect(group['agent:rollbackRun']('run-1')).resolves.toEqual({ status: 'restored', ref: 'r', tree: 't' })
    await expect(group['agent:rewindRun']('run-1')).resolves.toEqual({ status: 'rewound' })
    expect(rewind).toHaveBeenCalledWith({ runId: 'run-1' })
  })

  it('still refuses an id that could name another ref', async () => {
    const group = checkpointLocalOps({ checkpoints: { rewind: vi.fn() } } as never)
    await expect(group['agent:rewindRun']('../heads/main')).rejects.toThrow('invalid_run_id')
    await expect(group['agent:rewindRun']({ runId: '../heads/main' })).rejects.toThrow('invalid_run_id')
    await expect(group['agent:rewindRun'](undefined)).rejects.toThrow('invalid_run_id')
  })
})

describe('checkpoint availability op', () => {
  it('is a read that forwards the run id and refuses a malformed one', async () => {
    const hasCheckpoint = vi.fn(() => ({ available: true as const }))
    const op = checkpointLocalOps({ checkpoints: { hasCheckpoint } } as never)['agent:runCheckpoint']
    await expect(op({ runId: 'run-1' })).resolves.toEqual({ available: true })
    expect(hasCheckpoint).toHaveBeenCalledWith({ runId: 'run-1' })
    await expect(op({ runId: '../heads/main' })).rejects.toThrow('invalid_run_id')
    await expect(checkpointLocalOps({} as never)['agent:runCheckpoint']({ runId: 'run-1' }))
      .rejects.toThrow('checkpoint_unavailable')
  })
})

// G6: 倒回对话 is its own write. It validates the same id shape and leaves every decision about which
// turns are discarded to the host's checkpoint service.
describe('conversation rewind op', () => {
  it('forwards the run id to the host service', async () => {
    const rewind = vi.fn(() => ({ status: 'rewound' as const, discardedFrom: 3 }))
    const op = checkpointLocalOps({ checkpoints: { rewind } } as never)['agent:rewindRun']
    await expect(op({ runId: 'run-2' })).resolves.toEqual({ status: 'rewound', discardedFrom: 3 })
    expect(rewind).toHaveBeenCalledWith({ runId: 'run-2' })
  })

  it('refuses a malformed id or a host without checkpoints', async () => {
    const rewind = vi.fn()
    const op = checkpointLocalOps({ checkpoints: { rewind } } as never)['agent:rewindRun']
    await expect(op({ runId: '../heads/main' })).rejects.toThrow('invalid_run_id')
    await expect(op({})).rejects.toThrow('invalid_run_id')
    await expect(checkpointLocalOps({} as never)['agent:rewindRun']({ runId: 'run-1' }))
      .rejects.toThrow('checkpoint_unavailable')
    expect(rewind).not.toHaveBeenCalled()
  })
})
