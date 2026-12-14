import { describe, expect, it } from 'vitest'
import { repairStreamingMarkdown } from './repair'

describe('repairStreamingMarkdown', () => {
  it('keeps the line being written and closes the fence', () => {
    expect(repairStreamingMarkdown('```js\nconst a = 1\nconst b =')).toBe('```js\nconst a = 1\nconst b =\n```')
  })

  it('keeps a code fence that is already closed', () => {
    const closed = '```js\nconst a = 1\n```'
    expect(repairStreamingMarkdown(closed)).toBe(closed)
  })

  it('treats an unclosed bold or code run as closed', () => {
    expect(repairStreamingMarkdown('**bold')).toBe('**bold**')
    expect(repairStreamingMarkdown('**bold**')).toBe('**bold**')
    expect(repairStreamingMarkdown('use `code')).toBe('use `code`')
    expect(repairStreamingMarkdown('use `code` here')).toBe('use `code` here')
  })

  it('hides a half-written marker', () => {
    expect(repairStreamingMarkdown('hello **')).toBe('hello ')
    expect(repairStreamingMarkdown('hello ~~')).toBe('hello ')
  })

  it('leaves a lone asterisk or tilde alone: globs, multiplication and ranges are text', () => {
    expect(repairStreamingMarkdown('see `*.ts` files')).toBe('see `*.ts` files')
    expect(repairStreamingMarkdown('cost = 2 * 3 per unit')).toBe('cost = 2 * 3 per unit')
    expect(repairStreamingMarkdown('price ~ 20')).toBe('price ~ 20')
  })

  it('keeps the header it already wrote until the delimiter row is complete', () => {
    expect(repairStreamingMarkdown('intro\n\n| a | b |')).toBe('intro\n\n| a | b |')
    expect(repairStreamingMarkdown('intro\n\n| a | b |\n| --- |')).toBe('intro\n\n| a | b |')
    const table = 'intro\n\n| a | b |\n| --- | --- |\n| 1 | 2 |'
    expect(repairStreamingMarkdown(table)).toBe(table)
  })

  it('accepts a single-column table once its delimiter row is complete', () => {
    const table = '| a |\n| --- |\n| 1 |'
    expect(repairStreamingMarkdown(table)).toBe(table)
  })

  it('leaves ordinary text untouched', () => {
    expect(repairStreamingMarkdown('plain text with 3.14 and a.b')).toBe('plain text with 3.14 and a.b')
  })
})