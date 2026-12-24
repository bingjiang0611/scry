import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { RESUME_FALLBACK_RETIRED, resumeFallbackCommandId } from './conversation-resume-fallback'
import { PROVIDER_RESUME_FAILURE } from './providers/provider-resume-failure'
import type { ConversationSendRequest } from '../shared/conversation-api'
import type { Conversation } from '../shared/conversation'
import type { ManagedConversationStart } from './conversation-service-deps'
import { isCommandId } from '../shared/runtime'

const target = { providerId: 'codex' as const, permissionMode: 'default' as const }
let root: string
let cwd: string
let store: ConversationStore

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'scry-fallback-resolution-'))
  cwd = join(root, 'workspace')
  await mkdir(cwd)
  store = new ConversationStore(join(root, 'data'))
})

afterEach(async () => {
  await rm(root, { recursive: true, force: true })
})

function gate() {
  let open!: () => void
  const promise = new Promise<void>(resolve => { open = resolve })
  return { promise, open }
}

async function newService(
  startAppRun: (managed: ManagedConversationStart, started: ManagedConversationStart[]) => Promise<{ runId: string }>
) {
  const started: ManagedConversationStart[] = []
  const service = new ConversationService({
    store,
    resolveContinuationKey: async () => 'identity-a',
    supportsHistoricalInput: () => true,
    startAppRun: async (_request, { managedConversation: managed }) => {
      started.push(managed)
      return startAppRun(managed, started)
    }
  })
  return { service, started }
}

async function sendRequest(service: ConversationService, conversationId: string, commandId: string, prompt = 'original') {
  const preview = await service.preview(conversationId, target)
  if (preview.continuation.kind === 'blocked') throw new Error(preview.continuation.reason)
  return {
    ...target,
    conversationId,
    expectedRevision: preview.revision,
    expectedContinuationKey: preview.target.continuationKey,
    commandId,
    prompt,
    selectedItems: preview.missingItems.map(item => item.ref)
  } satisfies ConversationSendRequest
}

async function accepted(managed: ManagedConversationStart, nativeSessionId: string) {
  await managed.onTerminal({
    status: 'completed',
    finalItems: [],
    receipt: {
      contextHash: managed.historicalContext?.contentHash ?? null,
      status: 'accepted',
      textHash: managed.inputTextHash,
      nativeSessionId,
      source: 'codex_turn_start_response'
    },
    archive: { sessionId: `archive-${managed.runId}` }
  })
}

async function resumeFailed(managed: ManagedConversationStart, coded = true) {
  const detail = 'thread not found: native-b'
  await managed.onTerminal({
    status: 'failed',
    finalItems: [],
    receipt: { contextHash: null, status: 'not_sent', reason: detail },
    failureReason: coded ? `${PROVIDER_RESUME_FAILURE}: ${detail}` : detail
  })
}

function dispatchTurn(conversation: Conversation | null, commandId: string) {
  const turn = conversation?.turns.find(candidate => candidate.origin === 'dispatch' && candidate.commandId === commandId)
  return turn?.origin === 'dispatch' ? turn : undefined
}

function dispatchStatuses(conversation: Conversation | null) {
  return conversation?.turns.map(turn => turn.origin === 'dispatch' ? turn.delivery.status : turn.origin)
}

describe('resume fallback keeps the delivered answer visible to the original command', () => {
  it('publishes the fallback outcome on the original turn without rewriting its delivery', async () => {
    const done = gate()
    const { service, started } = await newService(async (managed) => {
      if (managed.resumeSessionId) await resumeFailed(managed)
      else {
        await accepted(managed, `native-${started.length}`)
        if (managed.resumeFallback) done.open()
      }
      return { runId: managed.runId }
    })
    const created = await service.create(cwd)
    await service.send(await sendRequest(service, created.id, 'first-command-1', 'first'))
    const second = await sendRequest(service, created.id, 'original-command', 'original')
    const originalResult = await service.send(second)
    expect(originalResult.status).toBe('accepted')
    await done.promise
    await expect.poll(async () => dispatchStatuses(await store.read(created.id)))
      .toEqual(['accepted', 'not_sent', 'accepted'])

    const page = await service.read(created.id)
    expect(page.turns.map(turn => turn.delivery.status)).toEqual(['accepted', 'not_sent', 'accepted'])
    const original = page.turns.find(turn => turn.commandId === 'original-command')
    expect(original?.delivery).toEqual({ status: 'not_sent', reason: 'thread not found: native-b' })
    expect(original?.fallback?.delivery.status).toBe('accepted')
    expect(started).toHaveLength(3)
  })

  it('publishes the fallback outcome when the original command is on an older page', async () => {
    const done = gate()
    const { service } = await newService(async (managed) => {
      if (managed.resumeSessionId) await resumeFailed(managed)
      else {
        await accepted(managed, `native-${managed.runId}`)
        if (managed.resumeFallback) done.open()
      }
      return { runId: managed.runId }
    })
    const created = await service.create(cwd)
    await service.send(await sendRequest(service, created.id, 'first-command-1', 'first'))
    await service.send(await sendRequest(service, created.id, 'original-command', 'original'))
    await done.promise
    await expect.poll(async () => (await store.read(created.id))?.turns.length).toBe(3)
    const fallback = (await store.read(created.id))!.turns.at(-1)!

    const older = await service.read(created.id, fallback.ordinal - 1)
    expect(older.turns.map(turn => turn.commandId)).toEqual(['first-command-1', 'original-command'])
    const original = older.turns.find(turn => turn.commandId === 'original-command')
    expect(original?.delivery.status).toBe('not_sent')
    expect(original?.fallback?.delivery.status).toBe('accepted')
  })

  it('does not treat a pending or unknown fallback as a final not_sent, and never replays the original request', async () => {
    let fallbackManaged: ManagedConversationStart | undefined
    const { service, started } = await newService(async (managed) => {
      if (managed.resumeSessionId) await resumeFailed(managed)
      else if (managed.resumeFallback) fallbackManaged = managed
      else await accepted(managed, 'native-a')
      return { runId: managed.runId }
    })
    const created = await service.create(cwd)
    await service.send(await sendRequest(service, created.id, 'first-command-1', 'first'))
    const originalRequest = await sendRequest(service, created.id, 'original-command', 'original')
    await service.send(originalRequest)
    await expect.poll(() => started.length).toBe(3)
    await expect.poll(async () => dispatchStatuses(await store.read(created.id))?.at(-1)).toBe('pending')

    const pendingPage = await service.read(created.id)
    const pendingOriginal = pendingPage.turns.find(turn => turn.commandId === 'original-command')
    expect(pendingOriginal?.delivery.status).toBe('not_sent')
    expect(pendingOriginal?.fallback?.delivery.status).toBe('pending')
    await expect(service.send(originalRequest)).rejects.toThrow('尚未确认')
    expect(started).toHaveLength(3)

    await fallbackManaged!.onTerminal({
      status: 'failed',
      finalItems: [],
      receipt: {
        contextHash: null, status: 'unknown', textHash: fallbackManaged!.inputTextHash,
        reason: 'fallback receipt lost'
      },
      failureReason: 'fallback receipt lost'
    })
    await expect.poll(async () => dispatchStatuses(await store.read(created.id))?.at(-1)).toBe('unknown')
    const unknownPage = await service.read(created.id)
    const unknownOriginal = unknownPage.turns.find(turn => turn.commandId === 'original-command')
    expect(unknownOriginal?.delivery.status).toBe('not_sent')
    expect(unknownOriginal?.fallback?.delivery).toMatchObject({ status: 'unknown', reason: 'fallback receipt lost' })
    await expect(service.send(originalRequest)).rejects.toThrow('尚未确认')
    expect(started).toHaveLength(3)
  })

  it('keeps the original not_sent when the fallback also fails, and allows a fresh resend', async () => {
    const { service, started } = await newService(async (managed) => {
      if (managed.resumeSessionId) await resumeFailed(managed)
      else if (managed.resumeFallback) {
        await managed.onTerminal({
          status: 'failed',
          finalItems: [],
          receipt: { contextHash: null, status: 'not_sent', reason: 'fresh session refused' },
          failureReason: 'fresh session refused'
        })
      } else await accepted(managed, `native-${started.length}`)
      return { runId: managed.runId }
    })
    const created = await service.create(cwd)
    await service.send(await sendRequest(service, created.id, 'first-command-1', 'first'))
    const originalRequest = await sendRequest(service, created.id, 'original-command', 'original')
    await service.send(originalRequest)
    await expect.poll(async () => dispatchStatuses(await store.read(created.id)))
      .toEqual(['accepted', 'not_sent', 'not_sent'])

    const page = await service.read(created.id)
    const original = page.turns.find(turn => turn.commandId === 'original-command')
    expect(original?.delivery.status).toBe('not_sent')
    expect(original?.fallback?.delivery.status).toBe('not_sent')
    await expect(service.send(originalRequest)).resolves.toMatchObject({ status: 'not_sent' })
    const fresh = await service.send(await sendRequest(service, created.id, 'resend-command-1', 'original'))
    expect(fresh.status).toBe('accepted')
    expect(started).toHaveLength(4)
  })

  it('reports the fallback acceptance when the original request is retried, without replaying it', async () => {
    const done = gate()
    const { service, started } = await newService(async (managed) => {
      if (managed.resumeSessionId) await resumeFailed(managed)
      else {
        await accepted(managed, `native-${managed.ordinal}-${started.length}`)
        if (managed.resumeFallback) done.open()
      }
      return { runId: managed.runId }
    })
    const created = await service.create(cwd)
    await service.send(await sendRequest(service, created.id, 'first-command-1', 'first'))
    const originalRequest = await sendRequest(service, created.id, 'original-command', 'original')
    await service.send(originalRequest)
    await done.promise
    await expect.poll(async () => (await store.read(created.id))?.turns.length).toBe(3)
    const fallback = dispatchTurn(await store.read(created.id), resumeFallbackCommandId('original-command'))
    if (!fallback) throw new Error('fallback missing')

    await expect(service.send(originalRequest)).resolves.toEqual({
      status: 'accepted', runId: fallback.runId, disposition: 'duplicate'
    })
    expect(started).toHaveLength(3)
    expect(dispatchTurn(await store.read(created.id), 'original-command')?.delivery.status).toBe('not_sent')
  })

  it('rejects a host-derived fallback command claimed by a caller and ignores similar commands', async () => {
    const { service, started } = await newService(async (managed, started) => {
      if (managed.resumeSessionId) await resumeFailed(managed, false)
      else await accepted(managed, `native-${started.length}`)
      return { runId: managed.runId }
    })
    const created = await service.create(cwd)
    await service.send(await sendRequest(service, created.id, 'first-command-1', 'first'))
    const originalRequest = await sendRequest(service, created.id, 'original-command', 'original')
    await service.send(originalRequest)
    const before = (await store.read(created.id))!
    expect(dispatchTurn(before, 'original-command')?.delivery.status).toBe('not_sent')
    const binding = before.bindings.find(candidate => candidate.nativeSessionId !== undefined)!
    await store.retireBinding(created.id, before.revision, binding.id, RESUME_FALLBACK_RETIRED)

    const page = await service.read(created.id)
    expect(page.turns.find(turn => turn.commandId === 'original-command')?.fallback).toBeUndefined()

    const similar = `${'original-command'}:resume-fallback:${'0'.repeat(16)}`
    const current = (await store.read(created.id))!
    const forged = await sendRequest(service, created.id, similar, 'original')
    await expect(service.send({ ...forged, expectedRevision: current.revision })).resolves.toMatchObject({ status: 'accepted' })
    const afterSimilar = await service.read(created.id)
    expect(afterSimilar.turns.find(turn => turn.commandId === 'original-command')?.fallback).toBeUndefined()

    const latest = (await store.read(created.id))!
    const derivedRequest = await sendRequest(service, created.id, resumeFallbackCommandId('original-command'), 'original')
    const dispatches = started.length
    await expect(service.send({ ...derivedRequest, expectedRevision: latest.revision })).rejects.toThrow('只能由宿主')
    expect(started).toHaveLength(dispatches)
  })
})

describe('resume fallback command id', () => {
  it('keeps every derived id inside the shared command-id contract and legacy-compatible', () => {
    const original = 'x'.repeat(100)
    expect(isCommandId(original)).toBe(true)
    const derived = resumeFallbackCommandId(original)
    expect(isCommandId(derived)).toBe(true)
    expect(derived.length).toBeLessThanOrEqual(128)
    expect(derived).toBe(resumeFallbackCommandId(original))
    expect(derived).not.toBe(resumeFallbackCommandId(`${'x'.repeat(99)}y`))
    const longest = 'y'.repeat(128)
    expect(isCommandId(resumeFallbackCommandId(longest))).toBe(true)

    const legacyOriginal = 'legacy-command'
    const digest = createHash('sha256').update(legacyOriginal).digest('hex').slice(0, 16)
    expect(resumeFallbackCommandId(legacyOriginal)).toBe(`${legacyOriginal}:resume-fallback:${digest}`)
  })

  it('completes the whole fallback for a 100-character original command id', async () => {
    const done = gate()
    const { service } = await newService(async (managed) => {
      if (managed.resumeSessionId) await resumeFailed(managed)
      else {
        await accepted(managed, `native-${managed.runId}`)
        if (managed.resumeFallback) done.open()
      }
      return { runId: managed.runId }
    })
    const created = await service.create(cwd)
    await service.send(await sendRequest(service, created.id, 'first-command-1', 'first'))
    const longId = 'z'.repeat(100)
    await service.send(await sendRequest(service, created.id, longId, 'original'))
    await done.promise
    await expect.poll(async () => dispatchStatuses(await store.read(created.id)))
      .toEqual(['accepted', 'not_sent', 'accepted'])
    const page = await service.read(created.id)
    const original = page.turns.find(turn => turn.commandId === longId)
    expect(original?.fallback?.commandId).toBe(resumeFallbackCommandId(longId))
    expect(isCommandId(original!.fallback!.commandId)).toBe(true)
  })
})
