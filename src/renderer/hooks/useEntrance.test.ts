import { describe, expect, it } from 'vitest'
import { shouldSkipEntrance } from './useEntrance'

describe('entrance lateness', () => {
  it('shows at once when the trigger had to wait for a slow frame', () => {
    expect(shouldSkipEntrance(1000, 500)).toBe(true)
    expect(shouldSkipEntrance(1000 + 280, 1000)).toBe(false)
  })

  it('keeps the entrance when nothing recorded a trigger', () => {
    expect(shouldSkipEntrance(1000, 0)).toBe(false)
  })
})