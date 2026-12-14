import { describe, expect, it } from 'vitest'
import { MID_STREAM_ATTACH, streamStartOffset } from './StreamingAnswer'

describe('streamStartOffset', () => {
  it('paces a fresh answer from zero, so even the first chunk animates', () => {
    expect(streamStartOffset(true, 0)).toBe(0)
    expect(streamStartOffset(true, 120)).toBe(0)
  })

  it('keeps a mid-stream attach from replaying the whole answer', () => {
    expect(streamStartOffset(true, MID_STREAM_ATTACH + 1)).toBe(MID_STREAM_ATTACH + 1)
  })

  it('does not hide anything once the answer has settled', () => {
    expect(streamStartOffset(false, MID_STREAM_ATTACH + 1)).toBe(0)
  })
})