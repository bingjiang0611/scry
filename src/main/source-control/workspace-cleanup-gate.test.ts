import { describe, expect, it } from 'vitest'
import { CANCELLED_BEFORE_START, CANCELLED_WHILE_RUNNING, failedGitChild, ScCommandError } from './process'

describe('cancelled worktree cleanup cannot start before the Git child closes', () => {
  it('allows cleanup only for a command whose child reported close', () => {
    expect(failedGitChild(new ScCommandError(CANCELLED_WHILE_RUNNING, null, true, true))).toBe('interrupted')
  })

  it('refuses cleanup while the interrupted child has not reported close', () => {
    expect(failedGitChild(new ScCommandError(CANCELLED_WHILE_RUNNING, null, true, false))).toBe('running')
  })

  it('requires no cleanup when the command was cancelled before any child was spawned', () => {
    expect(failedGitChild(new ScCommandError(CANCELLED_BEFORE_START, null, true, false))).toBe('notStarted')
  })

  it('refuses cleanup for an error that cannot prove the Git child closed', () => {
    expect(failedGitChild(new Error('spawn failed'))).toBe('running')
    expect(failedGitChild(undefined)).toBe('running')
  })
})
