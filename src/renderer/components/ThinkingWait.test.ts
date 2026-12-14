import { describe, expect, it } from 'vitest'
import { thinkingWaitView } from './ThinkingWait'

describe('thinkingWaitView', () => {
  it('shows nothing during the first 300ms, so a fast first chunk never flashes', () => {
    expect(thinkingWaitView(true, false, false)).toBeNull()
  })

  it('shows the wait once it is armed and still waiting', () => {
    expect(thinkingWaitView(true, true, false)).toBe('in')
  })

  it('fades out when the first chunk arrives', () => {
    expect(thinkingWaitView(false, true, true)).toBe('out')
  })

  it('is gone after the exit, and comes back if the turn waits again', () => {
    expect(thinkingWaitView(false, false, false)).toBeNull()
    expect(thinkingWaitView(true, false, true)).toBeNull()
    expect(thinkingWaitView(true, true, true)).toBe('in')
  })
})