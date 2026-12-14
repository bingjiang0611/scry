import type { TraceEvent } from '../../shared/trace'

// 20 deltas 150 ms apart: a stream whose steady state is observable, instead of one
// burst that any path can only deliver as a single lump. Interval timings are then
// comparable between the in-process pipeline and the daemon.
const PACED_PROMPT = 'performance paced stream'
const CHUNKS = 20
const INTERVAL_MS = 150

export const isPacedStreamPrompt = (prompt: string): boolean =>
  prompt === PACED_PROMPT || prompt.startsWith(`${PACED_PROMPT}\n\n`)

// The soak-only pressure path: batching, renderer ACK and the large-stream lightweight
// Markdown transition, without any external Provider or user content.
export const isLongStreamPrompt = (prompt: string): boolean => prompt === 'performance long stream'

export async function emitLongStream(input: {
  runId: string
  emit: (event: TraceEvent) => void
  stopped: () => boolean
}): Promise<void> {
  for (let index = 0; index < 80; index++) {
    if (input.stopped()) return
    input.emit({
      id: `${input.runId}:delta:${index}`,
      runId: input.runId,
      ts: new Date().toISOString(),
      kind: 'model',
      stage: 'text_delta',
      messageId: `${input.runId}:message`,
      text: `${index % 8 === 0 ? `\n\n## Section ${index}\n\n` : ''}${'stream '.repeat(160)}`
    })
    await new Promise<void>((resolve) => { setTimeout(resolve, 5) })
  }
}

export async function emitPacedStream(input: {
  runId: string
  emit: (event: TraceEvent) => void
  stopped: () => boolean
  sleep?: (ms: number) => Promise<void>
}): Promise<void> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }))
  for (let index = 1; index <= CHUNKS; index++) {
    if (input.stopped()) return
    input.emit({
      id: `${input.runId}:paced:${index}`,
      runId: input.runId,
      ts: new Date().toISOString(),
      kind: 'model',
      stage: 'text_delta',
      messageId: `${input.runId}:paced`,
      text: `chunk ${index}\n`
    })
    await sleep(INTERVAL_MS)
  }
}

// A run whose live trace is past the host's single-response limit (4 MiB - 1 KiB), so a
// trace read must follow the host's chunked pages. Thinking is not cut by the live
// projection, which bounds tool bodies only. Held open until the run is stopped, so a
// test reads it while it is live.
export const isLargeTracePrompt = (prompt: string): boolean => prompt === 'performance large trace'

export async function emitLargeTrace(input: { runId: string; emit: (event: TraceEvent) => void; held: AbortSignal }): Promise<void> {
  for (let index = 0; index < 12; index++) {
    input.emit({ id: `${input.runId}:large:${index}`, runId: input.runId, ts: new Date().toISOString(), kind: 'model', stage: 'thinking',
      messageId: `${input.runId}:large:${index}`, thinking: `large trace block ${index} `.padEnd(512 * 1024, 'x') })
  }
  input.emit({ id: `${input.runId}:large:ready`, runId: input.runId, ts: new Date().toISOString(), kind: 'model', stage: 'text', text: 'large trace ready' })
  if (!input.held.aborted) await new Promise<void>((resolve) => input.held.addEventListener('abort', () => resolve(), { once: true }))
}

// The reveal fixture: a reply that is only valid when whole — prose, a fenced block and a
// table — delivered in slices, so half-written Markdown is on screen for most of the
// stream. The leading delay puts the first delta past the wait figure's arm time.
const MARKDOWN_PROMPT = 'performance paced markdown'
export const MARKDOWN_HEAD_DELAY_MS = 600
export const MARKDOWN_CHUNK_CHARS = 8
export const MARKDOWN_INTERVAL_MS = 120

export const isMarkdownStreamPrompt = (prompt: string): boolean =>
  prompt === MARKDOWN_PROMPT || prompt.startsWith(`${MARKDOWN_PROMPT}\n\n`)

export const MARKDOWN_STREAM_BODY = [
  '先说明节奏：正文按词揭示，代码按字母解码。',
  '',
  '这一段故意写长一些，用来检查流式正文在窄窗口里仍然正常换行：逐词揭示不应该把整行锁死，也不应该让容器横向溢出。如果换行失效，这段话会一直排到屏幕外面，读者只能横向滚动。',
  '',
  '```ts',
  'const paced = reveal(units)',
  'await paced.settle()',
  '```',
  '',
  '| 步骤 | 状态 |',
  '| --- | --- |',
  '| 读取 | 完成 |',
  '| 渲染 | 进行中 |'
].join('\n')

export function sliceMarkdown(body: string, size = MARKDOWN_CHUNK_CHARS): string[] {
  const slices: string[] = []
  for (let index = 0; index < body.length; index += size) slices.push(body.slice(index, index + size))
  return slices
}

export async function emitMarkdownStream(input: {
  runId: string
  emit: (event: TraceEvent) => void
  stopped: () => boolean
  sleep?: (ms: number) => Promise<void>
}): Promise<void> {
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) }))
  await sleep(MARKDOWN_HEAD_DELAY_MS)
  const messageId = `${input.runId}:message`
  for (const [index, text] of sliceMarkdown(MARKDOWN_STREAM_BODY).entries()) {
    if (input.stopped()) return
    input.emit({ id: `${input.runId}:markdown:${index}`, runId: input.runId, ts: new Date().toISOString(),
      kind: 'model', stage: 'text_delta', messageId, text })
    await sleep(MARKDOWN_INTERVAL_MS)
  }
}
