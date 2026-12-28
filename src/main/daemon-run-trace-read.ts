import type { ActiveRun } from '../shared/trace'
import { DESKTOP_HISTORY_CHUNK_BYTES, type DesktopTraceCursor, type DesktopRemoteTraceRead } from '../shared/desktop-remote'
import { isSupportedImageMimeType } from '../shared/runtime-input'
import type { AgentInputAttachment } from '../shared/runtime-types'
import { DaemonRunError, fail, record } from './daemon-run-error'
import { assembleByteChunks } from './remote/desktop-byte-chunks'
import { DESKTOP_ATTACHMENT_MAX_BYTES, DESKTOP_ATTACHMENT_MAX_COUNT, DESKTOP_ATTACHMENT_MAX_TOTAL_BYTES } from './remote/desktop-attachments'
import { text, uuid } from './remote/desktop-client-validation'


export type DaemonTraceCall = (
  request: Record<string, unknown>,
  options?: { replayable?: boolean }
) => Promise<Record<string, unknown>>

export async function readDaemonTrace(
  call: DaemonTraceCall,
  input: { context: unknown; runId: string; after?: DesktopTraceCursor; archive?: true; knownAttachments?: AgentInputAttachment[] }
): Promise<DesktopRemoteTraceRead> {
  const query = {
    kind: 'trace', context: input.context, runId: input.runId, images: true, byteChunks: true,
    ...(input.archive ? { archive: true } : { delta: input.after ? { after: input.after } : {} })
  }
  const page = async (chunk?: { id: string; offset: number }): Promise<Record<string, unknown>> => {
    const reply = await call({ op: 'desktop', query: chunk ? { ...query, chunk } : query }, { replayable: true })
    return record(reply.desktop) ? reply.desktop : fail()
  }
  let desktop = await page()
  if (desktop.kind === 'history_chunk') desktop = await assembleByteChunks(desktop, page, fail)
  if (desktop.kind === 'trace') {
    const run = desktop.run === null ? null : record(desktop.run) && typeof desktop.run.runId === 'string' ? desktop.run as unknown as ActiveRun : fail()
    if (run && desktop.imageCount !== undefined) {
      const attachments = await readDaemonImages(call, input.context, input.runId, desktop.imageCount, input.knownAttachments)
      if (attachments) run.attachments = attachments
    }
    const cursor = traceCursor(desktop.cursor) ?? (run && text(desktop.revision, 128)
      ? traceCursor({ revision: desktop.revision, count: run.items.length }) : undefined)
    return { kind: 'snapshot', run, ...(cursor ? { cursor } : {}) }
  }
  if (desktop.kind === 'trace_delta') {
    const base = typeof desktop.base === 'string' ? desktop.base : fail()
    const cursor = traceCursor({ revision: desktop.revision, count: desktop.count })
    if (!record(desktop.run) || !Array.isArray(desktop.changes)) throw new DaemonRunError('invalid_daemon_response')
    const run = desktop.run as unknown as Omit<ActiveRun, 'items'>
    if (desktop.imageCount !== undefined) {
      const attachments = await readDaemonImages(call, input.context, input.runId, desktop.imageCount, input.knownAttachments)
      if (attachments) run.attachments = attachments
    }
    return {
      kind: 'delta', run,
      base, cursor: cursor ?? fail(), changes: desktop.changes as never
    }
  }
  throw new DaemonRunError('invalid_daemon_response')
}

async function readDaemonImages(
  call: DaemonTraceCall,
  context: unknown,
  runId: string,
  count: unknown,
  known?: AgentInputAttachment[]
): Promise<AgentInputAttachment[] | undefined> {
  if (!Number.isSafeInteger(count) || Number(count) < 0 || Number(count) > DESKTOP_ATTACHMENT_MAX_COUNT) fail()
  if (Number(count) === 0) return known && known.length > 0 ? [] : undefined
  if (known && Number(count) === known.length) return known.length > 0 ? known : undefined
  const images: AgentInputAttachment[] = []
  let total = 0
  for (let index = 0; index < Number(count); index++) {
    const query = { kind: 'image', context, runId, index }
    const page = async (chunk?: { id: string; offset: number }): Promise<Record<string, unknown>> => {
      const reply = await call({ op: 'desktop', query: chunk ? { ...query, chunk } : query }, { replayable: true })
      return record(reply.desktop) ? reply.desktop : fail()
    }
    let response = await page()
    const { id, totalBytes, name, mimeType } = response
    if (response.kind !== 'image_chunk' || !uuid(id) || !text(name, 160) || !isSupportedImageMimeType(String(mimeType)) ||
      !Number.isSafeInteger(totalBytes) || Number(totalBytes) <= 0 || Number(totalBytes) > DESKTOP_ATTACHMENT_MAX_BYTES) fail()
    total += Number(totalBytes)
    if (total > DESKTOP_ATTACHMENT_MAX_TOTAL_BYTES) throw new DaemonRunError('daemon_attachment_limit_exceeded')
    const bytes = Buffer.alloc(Number(totalBytes))
    let offset = 0
    while (offset < bytes.length) {
      const length = Math.min(DESKTOP_HISTORY_CHUNK_BYTES, bytes.length - offset)
      if (response.kind !== 'image_chunk' || response.id !== id || response.offset !== offset || response.totalBytes !== totalBytes ||
        response.name !== name || response.mimeType !== mimeType || typeof response.data !== 'string' ||
        response.data.length !== 4 * Math.ceil(length / 3)) fail()
      const chunk = Buffer.from(response.data, 'base64')
      if (chunk.length !== length || chunk.toString('base64') !== response.data) fail()
      chunk.copy(bytes, offset)
      offset += length
      if (offset < bytes.length) response = await page({ id, offset })
    }
    images.push({ kind: 'image', name, mimeType: mimeType as AgentInputAttachment['mimeType'], dataBase64: bytes.toString('base64'), size: bytes.length })
  }
  return images
}

function traceCursor(value: unknown): DesktopTraceCursor | undefined {
  if (value === undefined) return undefined
  if (!record(value) || typeof value.revision !== 'string' || !Number.isSafeInteger(value.count)) return undefined
  return { revision: value.revision, count: value.count as number }
}
