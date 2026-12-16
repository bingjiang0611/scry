import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import Markdown from '../components/MarkdownImpl'

describe('streamed markdown reveal', () => {
  it('wraps newly revealed words in units', () => {
    const html = renderToStaticMarkup(
      <Markdown streaming reveal={{ kind: 'word', effect: 'blur', animateFrom: 0 }}>{'hello world'}</Markdown>
    )
    expect(html).toContain('stream-word')
  })

  it('leaves text that arrived before this mount plain, so nothing replays', () => {
    const html = renderToStaticMarkup(
      <Markdown streaming reveal={{ kind: 'word', effect: 'blur', animateFrom: 11 }}>{'hello world'}</Markdown>
    )
    expect(html).not.toContain('stream-word')
  })

  it('animates only text that arrived after the mount point', () => {
    // The second paragraph starts at offset 4: with a mount point of 5, its words
    // are newer than the mount and must still animate.
    const html = renderToStaticMarkup(
      <Markdown streaming reveal={{ kind: 'word', effect: 'blur', animateFrom: 5 }}>{'aa\n\nbb'}</Markdown>
    )
    expect(html).toContain('stream-word')
  })

  it('decodes only the last letters of the live code block', () => {
    const html = renderToStaticMarkup(
      <Markdown streaming reveal={{ kind: 'word', effect: 'blur', animateFrom: 0 }}>{'```\nconst alpha = 42\n```'}</Markdown>
    )
    expect(html).toContain('stream-decode')
    expect(html).toContain('data-glyph')
    expect(html).toContain('data-real')
  })

  it('decodes only the last seven letters of the tail cell', () => {
    const source = '| name | value |\n| --- | --- |\n| alpha | 0123456789abcdef |'
    const html = renderToStaticMarkup(
      <Markdown streaming reveal={{ kind: 'word', effect: 'blur', animateFrom: 0 }}>{source}</Markdown>
    )
    // The decoded letters stay in the DOM as spans, so the prefix before the tail is plain.
    expect(html).toContain('012345678')
    expect((html.match(/stream-decode/g) ?? []).length).toBe(7)
  })

  it('measures the decode tail on the normalized text react-markdown parses', () => {
    // normalizeMarkdownForDisplay inserts a space after each `**…**` here, so the raw
    // sampled length is much shorter than the parsed one. Measuring the tail on the raw
    // string would also decode the earlier `0123456789abcdef` cell.
    const prefix = Array.from({ length: 40 }, () => '**100%**后').join('')
    const source = `${prefix}\n\n| a | b |\n| --- | --- |\n| 0123456789abcdef | end |`
    const html = renderToStaticMarkup(
      <Markdown streaming reveal={{ kind: 'word', effect: 'blur', animateFrom: 0 }}>{source}</Markdown>
    )
    expect((html.match(/stream-decode/g) ?? []).length).toBe(3)
  })

  it('renders settled markdown plain', () => {
    const html = renderToStaticMarkup(<Markdown>{'hello world'}</Markdown>)
    expect(html).not.toContain('stream-word')
    expect(html).not.toContain('stream-decode')
  })

  it('keeps a half-written fence as a code block while streaming', () => {
    const html = renderToStaticMarkup(<Markdown streaming>{'```js\nconst a = 1\nconst b ='}</Markdown>)
    expect(html).toContain('<pre')
    expect(html).toContain('const b')
  })

  it('decodes the live tail of plain text as well as code', () => {
    const html = renderToStaticMarkup(
      <Markdown streaming reveal={{ kind: 'letter', effect: 'decode', animateFrom: 0 }}>{'subagent letters'}</Markdown>
    )
    expect(html).toContain('stream-decode')
  })
})