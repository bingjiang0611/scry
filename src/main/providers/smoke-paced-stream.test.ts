import { describe, expect, it } from 'vitest'
import { MARKDOWN_CHUNK_CHARS, MARKDOWN_INTERVAL_MS, MARKDOWN_STREAM_BODY, emitMarkdownStream, isMarkdownStreamPrompt, sliceMarkdown } from './smoke-paced-stream'
import type { TraceEvent } from '../../shared/trace'

const textOf = (event: TraceEvent): string => (event as { text?: string }).text ?? ''

describe('paced Markdown fixture', () => {
  it('recognizes its own prompt and nothing else', () => {
    expect(isMarkdownStreamPrompt('performance paced markdown')).toBe(true)
    expect(isMarkdownStreamPrompt('performance paced markdown\n\nextra words')).toBe(true)
    expect(isMarkdownStreamPrompt('performance paced stream')).toBe(false)
  })

  it('slices reassemble the body exactly within the chunk budget', () => {
    const slices = sliceMarkdown(MARKDOWN_STREAM_BODY)
    expect(slices.join('')).toBe(MARKDOWN_STREAM_BODY)
    expect(slices.every((slice) => slice.length <= MARKDOWN_CHUNK_CHARS)).toBe(true)
  })

  it('holds the answer back past the wait arm time, then spaces every delta', async () => {
    const delays: number[] = []
    const events: TraceEvent[] = []
    await emitMarkdownStream({
      runId: 'run-1',
      emit: (event) => events.push(event),
      stopped: () => false,
      sleep: async (ms) => { delays.push(ms) }
    })
    expect(delays[0]).toBeGreaterThan(300)
    expect(delays.slice(1).every((ms) => ms === MARKDOWN_INTERVAL_MS)).toBe(true)
    expect(events.length).toBe(sliceMarkdown(MARKDOWN_STREAM_BODY).length)
    expect(events.map(textOf).join('')).toBe(MARKDOWN_STREAM_BODY)
  })

  it('stops at the current slice once the run is stopped', async () => {
    const events: TraceEvent[] = []
    let emitted = 0
    await emitMarkdownStream({
      runId: 'run-2',
      emit: (event) => events.push(event),
      stopped: () => { emitted += 1; return emitted > 2 },
      sleep: async () => {}
    })
    expect(events.length).toBeLessThan(sliceMarkdown(MARKDOWN_STREAM_BODY).length)
  })
})