import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { conversationCoverage, conversationItemKey, type ConversationItemRef } from '../shared/conversation'
import type { TraceEvent } from '../shared/trace'
import { conversationItemsFromTrace, readConversationHistoryItem } from './conversation-history'
import type { HistoryReaderConnection } from './conversation-history-reader'
import { createHistorySnapshotStore } from '../daemon/mcp/groups/history'
import { createHistorySnapshotRouter } from '../daemon/mcp/history-snapshots'
import { ConversationService } from './conversation-service'
import { ConversationStore } from './conversation-store'
import { upsertTraceArchiveTurn } from './transcript-archive'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
let root: string, cwd: string, userData: string, store: ConversationStore
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'scry-steer-'))
  await mkdir(join(root, '工作 区'))
  cwd = await realpath(join(root, '工作 区'))
  userData = join(root, 'app')
  store = new ConversationStore(userData)
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

function events(runId: string, prompt: string, large = false): TraceEvent[] {
  const base = { runId, ts: '2026-10-01T00:00:00Z' }
  const text = (id: string): TraceEvent => ({ ...base, id, kind: 'model', stage: 'text', text: id })
  const steer = (messageId: string, status: 'accepted' | 'rejected'): TraceEvent => ({ ...base, id: messageId,
    kind: 'human', stage: 'steer', steer: { messageId, status, prompt, attachments: [] } })
  const items = [text('before'), steer('ignored', 'rejected'), steer('first', 'accepted'), text('after'),
    steer('second', 'accepted'), text('end')]
  if (large) items.push({ ...base, id: 'large-tool-result', kind: 'tool', stage: 'tool_result', text: 'x'.repeat(17 * 1024 * 1024) })
  return items
}

async function page(connection: HistoryReaderConnection, args: object) {
  const response = await fetch(connection.url, { method: 'POST', headers: { Authorization: `Bearer ${connection.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'scry_thread_read', arguments: args } }) })
  const body = await response.json() as { result: { content: Array<{ text: string }> } }
  return JSON.parse(body.result.content[0].text) as { items: { id: string; role: string }[]; text: string; contentHash: string; nextOffset: number | null }
}

async function session(steer: string, legacy?: 'valid' | 'corrupt', mode?: 'trailing' | 'replace' | 'child', parent = 'parent', large = false) {
  let cursor: number | null = null
  const contexts: string[] = []
  const recovered: string[] = []
  const daemonReads: string[][] = []
  const api = new ConversationService({ store, supportsHistoricalInput: () => true, supportsHistoryReader: () => true,
    handoffCursor: async ({ providerId }) => providerId === 'qoder' ? cursor : null,
    resolveContinuationKey: async ({ providerId }) => providerId,
    loadItemText: (conversation, ref) => readConversationHistoryItem(userData, conversation, ref),
    startAppRun: async (request, { managedConversation: run }) => {
      const runId = run.runId, userText = request.prompt
      const sessionId = run.resumeSessionId ?? `session-${runId}`
      const items = request.providerId === 'codex' ? events(runId, mode === 'child' && userText === 'start' ? parent : steer, large) : []
      const status = mode === 'trailing' && items.length ? 'cancelled' : 'completed'
      if (status === 'cancelled') items.splice(3)
      if (mode === 'replace' && items.length) {
        items[0] = { ...items[0], stage: 'text_delta', messageId: 'stream' }
        items[3] = { ...items[3], messageId: 'stream', runtimeMetadata: { replacesStreamedText: true } }
      }
      expect(upsertTraceArchiveTurn({ userDataDir: userData, cwd, sessionId, providerId: request.providerId,
        turn: { runId, userText, items, done: true, status, ts: Date.now() } })).toBe(true)
      const finalItems = legacy && items.length ? [
        { runId, itemId: 'user', contentHash: hash(userText) },
        { runId, itemId: 'assistant', contentHash: hash(legacy === 'valid' ? 'before\n\nafter\n\nend' : 'not this turn') }
      ] : await conversationItemsFromTrace({ userData, conversation: { cwd }, runId, userText, items })
      if (run.historicalContext) contexts.push(run.historicalContext.text)
      if (run.historyReader) {
        const reader = run.historyReader
        const snapshots = createHistorySnapshotStore()
        createHistorySnapshotRouter(snapshots).keep(sessionId, run.historyItems && run.historySnapshotId
          ? { runId, snapshotId: run.historySnapshotId, items: run.historyItems } : undefined)
        const snapshot = snapshots.get(runId)
        const bodies: string[] = []
        daemonReads.push(bodies)
        for (const { id, role } of (await page(reader, {})).items) {
          if (snapshot) {
            let next: number | null = 0, body = ''
            do {
              const result = await snapshot.source.read(id, next)
              body += result.text
              next = result.nextOffset
            } while (next !== null)
            bodies.push(body)
          }
          expect(role).toBe('user')
          let offset: number | null = 0, text = ''
          do {
            const part = await page(reader, { itemId: id, offset })
            text += part.text
            offset = part.nextOffset
            if (offset === null) expect(hash(text)).toBe(part.contentHash)
          } while (offset !== null)
          recovered.push(text)
        }
      }
      const { inputTextHash } = run.prepareInput([])
      run.onProviderDispatchAttempt?.()
      await run.onTerminal({ status, finalItems, archive: { sessionId }, receipt: {
        status: 'accepted', textHash: inputTextHash, contextHash: run.historicalContext?.contentHash ?? null,
        nativeSessionId: sessionId, source: request.providerId === 'codex' ? 'codex_turn_start_response' : 'qoder_transcript_user_uuid'
      } })
      return { runId }
    }
  })
  let { id } = await api.create(cwd)
  const preview = (providerId: 'codex' | 'qoder' = 'qoder') => api.preview(id, { providerId })
  const send = async (providerId: 'codex' | 'qoder', prompt: string, selection?: ConversationItemRef[]) => {
    const view = await preview(providerId)
    return api.send({ conversationId: id, expectedRevision: view.revision, expectedContinuationKey: view.target.continuationKey,
      commandId: `cmd-${prompt}`, prompt, providerId, selectedItems: selection ?? view.missingItems.map(item => item.ref) })
  }
  await expect(send('codex', 'start')).resolves.toMatchObject({ status: 'accepted' })
  if (mode === 'child') {
    const source = { kind: 'conversation' as const, conversationId: id }
    const p = await api.previewSideChat(source)
    id = (await api.createSideChat({ source, commandId: 'make-child', expectedThroughOrdinal: p.throughOrdinal,
      expectedThroughRunId: p.throughRunId, expectedPrefixFingerprint: p.prefixFingerprint,
      expectedManifestFingerprint: p.manifestFingerprint })).id
    await expect(send('codex', 'child')).resolves.toMatchObject({ status: 'accepted' })
  }
  return { id, api, contexts, recovered, daemonReads, preview, send, advance: () => { cursor = 2 } }
}

it.each([undefined, 'valid'] as const)('switches providers in trace order and credits each delivered entry once (legacy=%s)', async legacy => {
  const { id, api, contexts, preview, send } = await session('修改', legacy)
  const expected = ['start', 'before', '修改', 'after', '修改', 'end']
  const items = (await preview()).missingItems
  const refs = items.map(item => item.ref)
  expect(items.map(item => item.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
  expect(refs.map(ref => ref.contentHash)).toEqual(expected.map(hash))
  expect(new Set(refs.map(conversationItemKey)).size).toBe(expected.length)
  expect((await preview()).missingItems).toEqual(items)
  expect(await api.readItem(id, refs[2])).toBe('修改')
  await expect(api.readItem(id, { ...refs[2], contentHash: hash('foreign') })).rejects.toThrow()
  await send('qoder', 'continue')
  expect(JSON.parse(contexts[0]).messages).toEqual(items.map(({ ref, role }, i) => expect.objectContaining({ ref, role, text: expected[i] })))
  const saved = (await store.read(id))!
  expect(conversationCoverage(saved, saved.turns[0].bindingId)).toEqual(refs)
  expect((await preview()).missingItems).toEqual([])
  expect((await preview('codex')).missingItems.map(item => item.ref.contentHash)).toEqual([hash('continue')])
})

it('keeps budget-omitted steers pageable and does not credit them as delivered', async () => {
  const steer = '蓝鲸'.repeat(3500)
  const { contexts, recovered, send, preview } = await session(steer)
  await send('qoder', 'continue')
  expect(recovered).toEqual([steer, steer])
  expect(contexts[0]).not.toContain(steer)
  expect((await preview()).missingItems.map(item => item.ref.contentHash)).toEqual([hash(steer), hash(steer)])
})

it('reopens legacy history without rewriting the source turn, including its original receipt', async () => {
  const { id, send } = await session('modify', 'valid')
  const source = (await store.read(id))!.turns[0]
  await send('qoder', 'continue')
  const reopened = new ConversationStore(userData)
  const saved = (await reopened.read(id))!
  expect(saved.turns[0]).toEqual(source)
  expect((await reopened.history(id, saved.turns[1].runId))?.text).toContain('modify')
})

it('resolves every legacy preview ref before a switch', async () => {
  const { id, api, preview } = await session('modify', 'valid')
  for (const { ref } of (await preview()).missingItems) expect(hash(await api.readItem(id, ref))).toBe(ref.contentHash)
})

it('never applies another native session cursor when switching to a fresh provider', async () => {
  const { advance, send, contexts } = await session('修改')
  advance()
  expect(await send('qoder', 'fresh')).toMatchObject({ status: 'accepted' })
  expect(JSON.parse(contexts[0]).messages).toHaveLength(6)
})

it('does not let a whole-turn cursor hide individually omitted steers', async () => {
  const { send, advance, recovered } = await session('蓝鲸'.repeat(3500))
  await send('qoder', 'continue')
  advance()
  await expect(send('qoder', 'again')).resolves.toMatchObject({ status: 'accepted' })
  expect(recovered).toHaveLength(4)
})

it('retains cancellation and never fabricates a reply to a trailing steer', async () => {
  const { send, contexts } = await session('stop', undefined, 'trailing')
  await send('qoder', 'continue')
  expect(JSON.parse(contexts[0]).messages).toEqual(['start', 'before', 'stop'].map(text =>
    expect.objectContaining({ text, status: 'cancelled', delivery: 'accepted' })))
})

it('does not move replacement snapshots across accepted steers', async () => {
  const { send, contexts } = await session('modify', undefined, 'replace')
  await send('qoder', 'continue')
  expect(JSON.parse(contexts[0]).messages.map((m: { text: string }) => m.text))
    .toEqual(['start', 'before', 'modify', 'after', 'modify', 'end'])
})

it('pages omitted steers from the side chat itself and records their actual refs', async () => {
  const steer = '蓝鲸'.repeat(3500)
  const { id, send, recovered, preview } = await session(steer, undefined, 'child')
  const omitted = (await preview()).missingItems.filter(item => item.ref.contentHash === hash(steer))
  expect(await send('qoder', 'continue')).toEqual(expect.objectContaining({ status: 'accepted' }))
  expect(recovered).toEqual([steer, steer])
  expect((await store.read(id))!.turns.at(-1)).toMatchObject({ omittedItems: omitted.map(item => item.ref) })
})

it('serves both frozen and child steers to the daemon when both were omitted', async () => {
  const parent = '来源'.repeat(3500), child = '追加'.repeat(3500)
  const { send, recovered, daemonReads } = await session(child, undefined, 'child', parent)
  await expect(send('qoder', 'switch-child')).resolves.toMatchObject({ status: 'accepted' })
  expect(recovered.map(hash)).toEqual([parent, parent, parent, parent, child, child].map(hash))
  expect(daemonReads.map(items => items.map(hash))).toEqual([[parent, parent].map(hash), [parent, parent, child, child].map(hash)])
})

it('previews and switches with turn archives beyond the old 16 MiB source budget', async () => {
  const { preview, send, contexts } = await session('modify', undefined, undefined, 'parent', true)
  const items = (await preview()).missingItems
  expect(items.map(item => item.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant'])
  await expect(send('qoder', 'continue')).resolves.toMatchObject({ status: 'accepted' })
  expect(JSON.parse(contexts[0]).messages.map((message: { text: string }) => message.text))
    .toEqual(['start', 'before', 'modify', 'after', 'modify', 'end'])
})

it('cannot invent a split from an unrelated legacy assistant digest', async () => {
  const { preview, contexts } = await session('修改', 'corrupt')
  await expect(preview()).rejects.toThrow(/Steer.*hash/)
  expect(contexts).toEqual([])
})
