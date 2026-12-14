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