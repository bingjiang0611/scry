import 'reflect-metadata'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { cleanupTempDirs } from './host-process.fixtures'
import { startTestDaemon } from './host-process.harness'
import { DaemonRunTransport } from '../main/daemon-run-transport'
import type { DaemonRunRuntime } from '../main/daemon-run-runtime'
import { createDaemonRunSurface } from '../main/bootstrap/daemon-run-surface'
import { DEFAULT_MAX_FRAME } from '../main/remote/inner-mtls-protocol'
import { ProviderRegistry } from '../main/providers/registry'
import type { AgentInputAttachment } from '../shared/runtime'

afterEach(() => {
  vi.restoreAllMocks()
  cleanupTempDirs()
})

function screenshot(size: number): AgentInputAttachment {
  const bytes = Buffer.alloc(size, 0x8b)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
  return { kind: 'image', mimeType: 'image/png', name: 'screen.png', size, dataBase64: bytes.toString('base64') }
}

function runSurface(daemon: Awaited<ReturnType<typeof startTestDaemon>>, seen: Record<string, unknown>[]) {
  const transport = new DaemonRunTransport(async (request) => {
    seen.push(request)
    return daemon.request(request)
  })
  const runtime = {
    async start(input: { intentId: string; detail: string }) {
      const recorded = await transport.submit(input)
      return { runId: recorded.runId, bound: true }
    }
  } as unknown as DaemonRunRuntime
  const surface = createDaemonRunSurface({ transport, runtime, currentCwd: () => daemon.workspace })
  return { transport, surface }
}

it('sends a large local image through the daemon socket without putting base64 in the intent', async () => {
  const daemon = await startTestDaemon()
  const inputs = join(daemon.root, 'smoke-inputs.jsonl')
  vi.stubEnv('SCRY_ELECTRON_SMOKE_INPUTS', inputs)
  try {
    const seen: Record<string, unknown>[] = []
    const { transport, surface } = runSurface(daemon, seen)
    const image = screenshot(1024 * 1024)
    const bytes = Buffer.from(image.dataBase64, 'base64')
    expect(image.dataBase64.length).toBeGreaterThan(DEFAULT_MAX_FRAME)
    const payload = { prompt: 'describe this image', providerId: 'codex' as const, commandId: 'cmd-local-attachment', attachments: [image] }
    const result = await surface.start(payload)
    expect(seen.filter((request) => request.op === 'submit')).toHaveLength(1)
    const submit = seen.find((request) => request.op === 'submit')!
    expect(JSON.parse(String(submit.detail)).attachments).toEqual([
      expect.objectContaining({ kind: 'image', name: image.name, size: bytes.length, dataBase64: '', attachmentId: expect.any(String) })
    ])
    await vi.waitFor(async () => {
      const state = await transport.intentState(String(submit.intentId))
      expect(state).toMatchObject({ runId: result.runId, state: 'settled' })
    }, { timeout: 7_000 })
    expect(JSON.parse((await readFile(inputs, 'utf8')).trim()).attachments).toMatchObject([
      { kind: 'image', contentHash: createHash('sha256').update(bytes).digest('hex') }
    ])

    seen.length = 0
    await expect(surface.start(payload)).resolves.toEqual(result)
    expect(seen.map((request) => request.op)).toEqual(['intentStatusAtLog', 'submit'])
    expect(seen[1]).toEqual(submit)
    expect((await readFile(inputs, 'utf8')).trim().split('\n')).toHaveLength(1)
  } finally {
    vi.unstubAllEnvs()
    await daemon.dispose()
  }
}, 20_000)

it('sends a >1.6MB image in a managed conversation and deduplicates the same command', async () => {
  const provider = vi.spyOn(ProviderRegistry.prototype, 'run')
  const daemon = await startTestDaemon()
  try {
    const seen: Record<string, unknown>[] = []
    const transport = new DaemonRunTransport(async (request) => {
      seen.push(request)
      return daemon.request(request)
    })
    const created = await transport.localOp({ op: 'conversation', method: 'create', args: [daemon.workspace], read: false }) as { id: string }
    const preview = await transport.localOp({ op: 'conversation', method: 'preview', args: [created.id, { providerId: 'codex' }], read: true }) as { revision: number; target: { continuationKey: string } }
    const bytes = Buffer.alloc(1_600 * 1024, 0x8b)
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
    const request = {
      providerId: 'codex' as const,
      conversationId: created.id,
      commandId: randomUUID(),
      prompt: 'describe this managed image',
      attachments: [{ kind: 'image' as const, mimeType: 'image/png' as const, name: 'managed.png', size: bytes.length, dataBase64: bytes.toString('base64') }],
      expectedRevision: preview.revision,
      expectedContinuationKey: preview.target.continuationKey,
      selectedItems: []
    }
    expect(request.attachments[0]!.dataBase64.length).toBeGreaterThan(DEFAULT_MAX_FRAME)
    const first = await transport.localOp({ op: 'conversation', method: 'send', args: [request], read: false }) as { status: string; runId: string }
    expect(first).toMatchObject({ status: 'accepted', runId: expect.any(String) })
    const forwarded = seen.find((entry) => entry.op === 'conversation' && entry.method === 'send')!
    expect((forwarded.args as Array<{ attachments: Array<{ dataBase64: string; attachmentId: string }> }>)[0]!.attachments[0]).toMatchObject({ dataBase64: '', attachmentId: expect.any(String) })
    expect(seen.filter((entry) => entry.op === 'attachmentChunk').length).toBeGreaterThan(6)
    await vi.waitFor(async () => {
      expect(provider).toHaveBeenCalledTimes(1)
      const page = await transport.localOp({ op: 'conversation', method: 'read', args: [created.id], read: true }) as { turns: Array<{ delivery: { status: string } }> }
      expect(page.turns[0]?.delivery.status).toBe('accepted')
    }, { timeout: 7_000 })
    const received = provider.mock.calls[0]![1].attachments![0]!
    expect(createHash('sha256').update(Buffer.from(received.dataBase64, 'base64')).digest('hex')).toBe(createHash('sha256').update(bytes).digest('hex'))

    seen.length = 0
    const duplicate = await transport.localOp({ op: 'conversation', method: 'send', args: [request], read: false }) as { status: string; disposition: string; runId: string }
    expect(duplicate).toEqual({ status: 'accepted', disposition: 'duplicate', runId: first.runId })
    expect(provider).toHaveBeenCalledTimes(1)
    expect(seen.filter((entry) => entry.op === 'attachmentCommit')).toHaveLength(1)
  } finally {
    await daemon.dispose()
  }
}, 30_000)

it.each(['inline', 'chunked'] as const)('rejects changed content when retrying a %s screenshot across the frame limit', async (first) => {
  const daemon = await startTestDaemon()
  const inputs = join(daemon.root, 'smoke-inputs.jsonl')
  vi.stubEnv('SCRY_ELECTRON_SMOKE_INPUTS', inputs)
  try {
    const seen: Record<string, unknown>[] = []
    const { transport, surface } = runSurface(daemon, seen)
    const images = { inline: screenshot(512), chunked: screenshot(1024 * 1024) }
    const payload = { prompt: 'describe this image', providerId: 'codex' as const, commandId: 'cmd-same-screenshot' }
    const result = await surface.start({ ...payload, attachments: [images[first]] })
    const originalSubmit = seen.find((request) => request.op === 'submit')!
    await vi.waitFor(async () => {
      await expect(transport.intentState(String(originalSubmit.intentId))).resolves.toMatchObject({ runId: result.runId, state: 'settled' })
    }, { timeout: 7_000 })

    seen.length = 0
    const changed = first === 'inline' ? images.chunked : images.inline
    await expect(surface.start({ ...payload, attachments: [changed] })).rejects.toMatchObject({ reason: 'command_payload_conflict' })
    expect(seen.map((request) => request.op)).toEqual(first === 'inline' ? ['intentStatusAtLog', 'submit'] : ['submit'])
    expect(seen.at(-1)?.intentId).toBe(originalSubmit.intentId)
    expect((await readFile(inputs, 'utf8')).trim().split('\n')).toHaveLength(1)
  } finally {
    vi.unstubAllEnvs()
    await daemon.dispose()
  }
}, 20_000)
