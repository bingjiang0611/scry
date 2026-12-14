import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import * as archive from './transcript-archive'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import {
  decideResumeFallback, RESUME_FALLBACK_NOTE, RESUME_FALLBACK_STAGE, resumeFallbackCommandId, resumeFallbackEvent
} from './conversation-resume-fallback'
import { PROVIDER_RESUME_FAILURE } from './providers/provider-resume-failure'
import type { ManagedConversationStart } from './conversation-service-deps'
import type { ConversationSendRequest } from '../shared/conversation-api'

const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

function request(conversationId: string, revision: number, commandId: string): ConversationSendRequest {
  return {
    conversationId,
    expectedRevision: revision,
    expectedContinuationKey: 'identity-a',
    commandId,
    prompt: '接着回答',
    providerId: 'codex',
    selectedItems: [],
    permissionMode: 'default'
  }
}

describe('C4: the resume fallback is decided by the failure, not by the user', () => {
  it('retries only a resume failure that carries the fixed code', () => {
    // The Provider's code is the decision; its prose is only carried along for the user.
    expect(decideResumeFallback({
      providerId: 'codex', resumeSessionId: 'native-a', alreadyFallback: false,
      detail: `${PROVIDER_RESUME_FAILURE}: no rollout found for thread id 123`
    })).toMatchObject({ fallback: true })
    // A failure that no new session could fix stays a failure.
    for (const detail of [`${PROVIDER_RESUME_FAILURE}: 401 unauthorized`, `${PROVIDER_RESUME_FAILURE}: rate limit`,
      'fetch failed', 'command not found']) {
      expect(decideResumeFallback({ providerId: 'codex', resumeSessionId: 'native-a', alreadyFallback: false, detail }))
        .toMatchObject({ fallback: false })
    }
    // A turn that started fresh has nothing to fail to resume, and one retry is the limit.
    expect(decideResumeFallback({ providerId: 'codex', resumeSessionId: null, alreadyFallback: false,
      detail: PROVIDER_RESUME_FAILURE }).fallback).toBe(false)
    expect(decideResumeFallback({ providerId: 'codex', resumeSessionId: 'native-a', alreadyFallback: true,
      detail: PROVIDER_RESUME_FAILURE }).fallback).toBe(false)
    // Contract change: wording that looks like a resume failure, with no code, is not a fallback. A
    // fresh session is only ever opened for a failure the Provider itself named.
    for (const detail of ['no rollout found for thread id 123', 'session not found', '原生会话不存在', 'cannot resume']) {
      expect(decideResumeFallback({ providerId: 'codex', resumeSessionId: 'native-a', alreadyFallback: false, detail }))
        .toMatchObject({ fallback: false })
    }
  })

  // The same failure, told in different words, must reach the same decision: only the code is read.
  it('does not read the wording of the failure', () => {
    const decisions = ['no rollout found for thread id 9', '这个线程已经找不到了', 'gone: 42']
      .map(detail => decideResumeFallback({ providerId: 'qoder', resumeSessionId: 'native-1', alreadyFallback: false,
        detail: `${PROVIDER_RESUME_FAILURE}: ${detail}` }))
    expect(decisions.map(decision => decision.fallback)).toEqual([true, true, true])
  })

  // The App reads this event to say the conversation continued in a new session, and how much of it
  // the new session was given.
  it('records the fallback with the coverage the new session received', () => {
    const event = resumeFallbackEvent({
      id: 'event-1', runId: 'run-1', at: '2026-10-01T00:00:00.000Z',
      fromNativeSessionId: 'native-a', handedItems: 4, coveredThroughOrdinal: 3
    })
    expect(event).toMatchObject({
      kind: 'harness', stage: RESUME_FALLBACK_STAGE, text: RESUME_FALLBACK_NOTE,
      runtimeMetadata: { fromNativeSessionId: 'native-a', handedItems: 4, coveredThroughOrdinal: 3 }
    })
  })

  it('derives the retry command from the original, so a replay is one attempt', () => {
    expect(resumeFallbackCommandId('cmd-1')).toBe(resumeFallbackCommandId('cmd-1'))
    expect(resumeFallbackCommandId('cmd-1')).not.toBe('cmd-1')
    expect(resumeFallbackCommandId('cmd-2')).not.toBe(resumeFallbackCommandId('cmd-1'))
  })
})

describe('C4: a failed resume opens one fresh session and hands the conversation over', () => {
  it('continues the same message in a new native session without asking for confirmation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'scry-resume-fallback-'))
    roots.push(root)
    await mkdir(join(root, 'project'))
    const cwd = await realpath(join(root, 'project'))
    const started: ManagedConversationStart[] = []
    const store = new ConversationStore(join(root, 'user-data'))
    const service: ConversationService = new ConversationService({
      store,
      resolveContinuationKey: async () => 'identity-a',
      supportsHistoricalInput: () => true,
      supportsHistoryReader: () => false,
      startAppRun: async (_request, { managedConversation: managed }) => {
        started.push(managed)
        managed.onProviderDispatchAttempt?.()
        if (managed.resumeSessionId) {
          // The stored native session is gone, and nothing was delivered. The receipt carries the
          // Provider's fixed code, which is what the decision reads.
          await managed.onTerminal({
            status: 'failed',
            finalItems: [],
            // A real adapter refuses in its own words; only the settlement adds the fixed code.
            receipt: { contextHash: null, status: 'not_sent', reason: 'thread not found: native-b' },
            failureReason: `${PROVIDER_RESUME_FAILURE}: thread not found: native-b`
          })
        } else {
          // The answer is archived under this run, so a later handoff can read what it said.
          expect(archive.upsertTraceArchiveTurn({
            userDataDir: join(root, 'user-data'), cwd, sessionId: 'archive-c', providerId: 'codex',
            turn: {
              runId: managed.runId, userText: '接着回答',
              items: [{ id: 'assistant', runId: managed.runId, ts: '2026-10-01T00:00:00Z', kind: 'model', stage: 'text', text: 'answer' }],
              done: true, status: 'completed', ts: Date.now()
            }
          })).toBe(true)
          await managed.onTerminal({
            status: 'completed',
            finalItems: [{ runId: managed.runId, itemId: 'assistant', contentHash: hash('answer') }],
            receipt: {
              contextHash: managed.historicalContext?.contentHash ?? null, status: 'accepted',
              textHash: managed.inputTextHash,
              nativeSessionId: started.length === 1 ? 'native-b' : 'native-c',
              source: 'codex_turn_start_response'
            },
            archive: { sessionId: 'archive-c' }
          })
        }
        return { runId: managed.runId }
      }
    })
    const created = await service.create(cwd)
    // First turn binds a native session, so the next one is a resume.
    await service.send(request(created.id, created.revision, 'cmd-first'))

    const afterFirst = await store.read(created.id)
    const second = await service.send(request(created.id, afterFirst!.revision, 'cmd-second'))
    expect(second.status).toBe('accepted')
    // The fallback starts from the failed turn's settlement, not from the send call, so wait for it.
    await expect.poll(() => started.length, { timeout: 10_000 }).toBe(3)
    // Two attempts: the resume that failed, then the fresh session that carries the answer.
    const [resumed, fallback] = [started[1]!, started[2]!]
    expect(resumed.resumeSessionId).toBe('native-b')
    expect(fallback.resumeSessionId).toBeNull()
    // The run records what the new session was handed, so the App can say "已用新会话继续".
    expect(fallback.resumeFallback).toMatchObject({ fromNativeSessionId: 'native-b' })
    expect(fallback.resumeFallback!.handedItems).toBeGreaterThan(0)
    // The failed attempt is recorded as not sent, and the fallback carries the answer: the user's
    // message reaches the Provider exactly once.
    // The fallback turn's receipt lands after the turn row exists, so wait for the delivered state
    // rather than for the row count: a `pending` row here would mean the message was never delivered.
    await expect.poll(async () => {
      const turns = (await store.read(created.id))!.turns
      return turns.length === 3
        ? turns.map((turn) => turn.origin === 'dispatch' ? turn.delivery.status : turn.origin)
        : null
    }, { timeout: 10_000 }).toEqual(['accepted', 'not_sent', 'accepted'])
    const conversation = await store.read(created.id)
    // The dead session is retired, so nothing can try to resume it again.
    expect(conversation!.bindings.map((binding) => binding.retiredReason === undefined))
      .toEqual([false, true])
  })
})