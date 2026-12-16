import { describe, expect, it } from 'vitest'
import { endTruncate, graphemeLength, graphemes, middleTruncate, splitMiddle } from './truncate'

describe('grapheme counting', () => {
  it('treats an emoji sequence as one cluster so a cut cannot split it', () => {
    expect(graphemeLength('👨‍👩‍👧‍👦')).toBe(1)
    expect(graphemes('a👨‍👩‍👧‍👦b')).toEqual(['a', '👨‍👩‍👧‍👦', 'b'])
  })

  it('keeps combining marks attached to their base', () => {
    expect(graphemeLength('é')).toBe(1)
  })
})

describe('splitMiddle', () => {
  it('keeps a path\'s last folder and file', () => {
    expect(splitMiddle('/Users/bingjiang/apps/desktop/src/main.ts'))
      .toEqual({ head: '/Users/bingjiang/apps/desktop/', tail: 'src/main.ts' })
  })

  it('keeps a file\'s version and extension together', () => {
    expect(splitMiddle('Report-v2-final.pdf').tail).toBe('-v2-final.pdf')
  })

  it('keeps an id\'s last groups', () => {
    expect(splitMiddle('INV-2026-10-0425').tail).toBe('-10-0425')
  })

  it('keeps an email\'s domain', () => {
    expect(splitMiddle('someone@example.com').tail).toBe('@example.com')
  })

  it('keeps both ends of a long value with no separator', () => {
    const { head, tail } = splitMiddle('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0')
    expect(head.length).toBeGreaterThan(0)
    expect(tail.length).toBeGreaterThan(0)
    expect(head + tail).toBe('a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0')
  })

  it('leaves a short value whole instead of splitting it for nothing', () => {
    expect(splitMiddle('abc-1')).toEqual({ head: 'abc-1', tail: '' })
  })

  it('never returns the whole value as the tail, and never drops characters', () => {
    for (const value of ['/Users/bingjiang/apps/main.ts', 'INV-2026-10-0425', 'a@example.com', 'x'.repeat(64)]) {
      const { head, tail } = splitMiddle(value)
      expect(tail).not.toBe(value)
      expect(head + tail).toBe(value)
      expect(head.length).toBeGreaterThan(0)
    }
  })
})

describe('string cuts', () => {
  it('middle-cuts within the budget while keeping the tail', () => {
    expect(middleTruncate('INV-2026-10-0425', 12)).toBe('INV-20…-0425')
  })

  it('returns the value untouched when it already fits', () => {
    expect(middleTruncate('INV-1', 12)).toBe('INV-1')
  })

  it('end-cuts within the budget', () => {
    expect(endTruncate('abcdefghij', 5)).toBe('abcd…')
    expect(endTruncate('abc', 5)).toBe('abc')
  })

  it('leaves emoji and combining text whole when it fits by grapheme', () => {
    expect(endTruncate('👨‍👩‍👧‍👦', 5)).toBe('👨‍👩‍👧‍👦')
    expect(endTruncate('e\u0301x', 2)).toBe('e\u0301x')
  })

  it('end-cuts on grapheme boundaries without splitting clusters', () => {
    expect(endTruncate('a👨‍👩‍👧‍👦bc', 3)).toBe('a👨‍👩‍👧‍👦…')
    expect(endTruncate('e\u0301xyz', 3)).toBe('e\u0301x…')
  })
})
