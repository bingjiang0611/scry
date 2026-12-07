import { describe, expect, it } from 'vitest'
import { CANCELLED_BEFORE_START, CANCELLED_WHILE_RUNNING, childClosedOrNotSpawned, ScCommandError } from './process'

describe('cancelled worktree cleanup cannot start before the Git child closes', () => {
  it('allows cleanup only for a command whose child reported close', () => {
    expect(childClosedOrNotSpawned(new ScCommandError(CANCELLED_WHILE_RUNNING, null, true, true))).toBe(true)
  })

  it('refuses cleanup while the interrupted child has not reported close', () => {
    expect(childClosedOrNotSpawned(new ScCommandError(CANCELLED_WHILE_RUNNING, null, true, false))).toBe(false)
  })

  it('allows cleanup when the command was cancelled before any child was spawned', () => {
    expect(childClosedOrNotSpawned(new ScCommandError(CANCELLED_BEFORE_START, null, true, false))).toBe(true)
  })

  it('refuses cleanup for an error that cannot prove the Git child closed', () => {
    expect(childClosedOrNotSpawned(new Error('spawn failed'))).toBe(false)
    expect(childClosedOrNotSpawned(undefined)).toBe(false)
  })
})