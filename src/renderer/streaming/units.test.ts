import { describe, expect, it } from 'vitest'
import { streamUnits } from './units'

describe('streamUnits', () => {
  it('keeps words whole and waits for the closing space', () => {
    expect(streamUnits('hello big', 'word').map((unit) => unit.text)).toEqual(['hello '])
    expect(streamUnits('hello big', 'word', true).map((unit) => unit.text)).toEqual(['hello ', 'big'])
  })

  it('reveals CJK by character and keeps closing punctuation with it', () => {
    expect(streamUnits('你好，世界', 'word').map((unit) => unit.text)).toEqual(['你', '好，', '世', '界'])
  })

  it('cuts a phrase after its closing punctuation', () => {
    expect(streamUnits('one two. three', 'phrase').map((unit) => unit.text)).toEqual(['one two. '])
    expect(streamUnits('one two. three', 'phrase', true)).toEqual([
      { start: 0, text: 'one two. ' },
      { start: 9, text: 'three' }
    ])
  })

  it('never releases a phrase before its terminator arrives', () => {
    expect(streamUnits('one two', 'phrase')).toEqual([])
  })

  it('keeps CJK phrase punctuation in the same unit', () => {
    expect(streamUnits('第一句。第二', 'phrase').map((unit) => unit.text)).toEqual(['第一句。'])
  })

  it('splits letters by code point', () => {
    expect(streamUnits('a😀b', 'letter').map((unit) => unit.text)).toEqual(['a', '😀', 'b'])
  })

  it('covers the whole text without gaps', () => {
    const text = 'code: `a.b` and 3.14 done, next'
    expect(streamUnits(text, 'word', true).map((unit) => unit.text).join('')).toBe(text)
  })
})