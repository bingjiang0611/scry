import { createHash } from 'node:crypto'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ConversationStore, decodeConversation } from './conversation-store'
import { ConversationService } from './conversation-service'
import { deleteConversationHistory } from './conversation-history'
import { planConversationDeletion, resolveConversationDeletionRuns } from './conversation-deletion'
import { planConversationContinuation } from '../shared/conversation'
import type { Conversation, ConversationDeletionResult } from '../shared/conversation'
import * as io from '../shared/turn-capture/io'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
let directory: string
let userData: string
let cwd: string
let store: ConversationStore
const success: ConversationDeletionResult = { ok: true, deleted: ['frozen handoff bodies'], retained: ['ownership tombstone'], failed: [] }
const seed = (nativeSessionId: string, archiveSessionId = nativeSessionId) => store.create(cwd, {
  target: { providerId: 'codex', continuationKey: 'identity' }, nativeSessionId, archivedAt: 1,
  turns: [{ runId: 'captured-run', archive: { sessionId: archiveSessionId }, items: [{ runId: 'captured-run', itemId: 'user', contentHash: hash('prompt') }], nativeItems: [] }]
})
const cachePath = (conversation: Conversation) => join(userData, 'conversation-history-v1', hash(JSON.stringify([conversation.id, cwd])))

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'scry-conversation-delete-'))
  userData = join(directory, 'app')
  await mkdir(join(directory, 'workspace'))
  cwd = await realpath(join(directory, 'workspace'))
  store = new ConversationStore(userData)
})
afterEach(async () => { vi.restoreAllMocks(); await rm(directory, { recursive: true, force: true }) })

describe('logical deletion scope and durable fence', () => {
  it('derives native scopes before archive aliases, preserving the correct run ownership', async () => {
    const conversation = await seed('native', 'archive-alias')
    const preview = planConversationDeletion(conversation, [conversation])
    expect(preview.targets.map(target => [target.externalSessionId, target.runIds])).toEqual([
      ['native', ['captured-run']], ['archive-alias', []]
    ])
    expect(preview.targets.every(target => target.sharedWith.length === 0)).toBe(true)
    expect(planConversationDeletion({ ...conversation, revision: 1 }, [conversation]).fingerprint).not.toBe(preview.fingerprint)
  })

  it('retains the whole physical binding when another logical conversation references its archive', async () => {
    const original = await seed('native-original', 'shared-archive')
    const branch = await seed('native-branch', 'shared-archive')
    const plan = planConversationDeletion(original, [original, branch])
    expect(plan.targets.every(target => target.sharedWith.includes(branch.id))).toBe(true)
    expect(plan.fingerprint).not.toBe(planConversationDeletion(original, [original]).fingerprint)
    const deletedBranch = { ...branch, deletion: { status: 'complete' as const, fingerprint: hash('delete'), result: success } }
    expect(planConversationDeletion(original, [original, deletedBranch]).targets.every(target => target.sharedWith.length === 0)).toBe(true)
  })

  it('retains evidence shared through run IDs, including an in-progress deletion', async () => {
    const original = await seed('native-original')
    const other = await seed('other-native', 'different-archive')
    await store.beginDeletion(other.id, other.revision, hash('operation'))
    const pending = (await store.read(other.id))!
    expect(planConversationDeletion(original, [original, pending]).targets[0].sharedWith).toEqual([other.id])
  })

  it('retains the entire evidence group when database-discovered runs reveal an otherwise hidden shared reference', async () => {
    const original = await seed('native', 'archive-alias')
    const other = await seed('other-native')
    other.turns[0].runId = 'hidden-run'
    other.turns[0].items[0].runId = 'hidden-run'
    const preview = planConversationDeletion(original, [original, other])
    expect(preview.targets.every(target => !target.sharedWith.length)).toBe(true)
    const resolved = resolveConversationDeletionRuns(preview, target => ({ status: 'ready', conflicts: [], runIds: target.externalSessionId === 'native' ? ['hidden-run'] : [] }), [other])
    expect(resolved.targets.every(target => target.sharedWith.includes(other.id))).toBe(true)
  })

  it('refuses unavailable or conflicting database ownership without inventing a clean scope', async () => {
    const original = await seed('native')
    const preview = planConversationDeletion(original, [])
    expect(() => resolveConversationDeletionRuns(preview, () => ({ status: 'unavailable', conflicts: [], runIds: [], error: 'db unavailable' }))).toThrow('db unavailable')
    expect(() => resolveConversationDeletionRuns(preview, () => ({ status: 'ready', conflicts: ['foreign-run'], runIds: [] }))).toThrow('foreign-run')
  })

  it('does not delete a physical native scope used by another catalog profile', async () => {
    const conversation = await seed('native')
    const plan = planConversationDeletion(conversation, [conversation], [{ providerId: 'codex', agentProfileId: 'named', cwd,
      sessionId: 'native', externalSessionId: 'native', preview: 'another profile', ts: 1 }])
    expect(plan.targets[0].sharedWith).toEqual(['profile:named'])
    const namedScope = { providerId: 'codex' as const, agentProfileId: 'named', cwd, nativeSessionId: 'native' }
    await expect(store.assertLegacyWriteAllowed(namedScope)).resolves.toBeUndefined()
    await expect(store.assertLegacyWriteAllowed(namedScope, {})).rejects.toThrow('归属统一对话')
  })

  it('rejects unarchived plans and malformed successful tombstones', async () => {
    const conversation = await store.create(cwd)
    expect(() => planConversationDeletion(conversation, [])).toThrow('先存档')
    expect(() => decodeConversation({ ...conversation, archivedAt: 1, deletion: { status: 'complete', fingerprint: hash('d') } })).toThrow()
    expect(() => decodeConversation({ ...conversation, archivedAt: 1, deletion: { status: 'complete', fingerprint: hash('d'), result: { ...success, failed: [{ store: 'archive', error: 'failed' }] } } })).toThrow()
  })

  it('keeps a failed deletion fenced and resumable across a cold store, then retains ownership after completion', async () => {
    let conversation = await seed('native')
    const fingerprint = planConversationDeletion(conversation, []).fingerprint
    conversation = await store.beginDeletion(conversation.id, conversation.revision, fingerprint)
    await expect(store.updateMetadata(conversation.id, conversation.revision, { kind: 'archive', archived: false })).rejects.toThrow('正在删除')
    await store.finishDeletion(conversation.id, fingerprint, { ...success, ok: false, reason: 'partial_failure', failed: [{ store: 'archive', error: 'read only' }] })
    store = new ConversationStore(userData)
    conversation = (await store.read(conversation.id))!
    expect(conversation.deletion?.status).toBe('pending')
    expect(planConversationContinuation(conversation, conversation.bindings[0]).kind).toBe('blocked')
    const retry = planConversationDeletion(conversation, [])
    await store.beginDeletion(conversation.id, retry.revision, retry.fingerprint)
    await store.finishDeletion(conversation.id, retry.fingerprint, success)
    const completed = (await new ConversationStore(userData).read(conversation.id))!
    expect(completed.deletion?.status).toBe('complete')
    await expect(store.assertLegacyWriteAllowed({ providerId: 'codex', cwd, nativeSessionId: 'native' })).rejects.toThrow('归属')
    await expect(store.assertLegacyWriteAllowed({ providerId: 'codex', cwd, nativeSessionId: 'captured-run' })).rejects.toThrow('归属')
  })

  it('authorizes only a pending owned scope and never bypasses another unknown writer', async () => {
    const conversation = await seed('native')
    const scope = { providerId: 'codex' as const, cwd, nativeSessionId: 'native' }
    await expect(store.assertLegacyWriteAllowed(scope, { ownerId: conversation.id })).rejects.toThrow('删除授权')
    await store.beginDeletion(conversation.id, 0, hash('operation'))
    await expect(store.assertLegacyWriteAllowed(scope, { ownerId: conversation.id })).resolves.toBeUndefined()
    await expect(store.assertLegacyWriteAllowed({ ...scope, nativeSessionId: 'foreign' }, { ownerId: conversation.id })).rejects.toThrow('不属于')
    const other = await store.create(cwd)
    await store.begin(other.id, { expectedRevision: 0, runId: 'captured-run', commandId: 'unknown-command', target: { providerId: 'codex', agentProfileId: 'named', continuationKey: 'other' }, payloadHash: hash('prompt'), items: [], selectedItems: [] })
    await store.recover(other.id, new Set())
    await expect(store.assertLegacyWriteAllowed(scope, { ownerId: conversation.id })).rejects.toThrow('未确认投递')
    const current = await store.list()
    expect(() => planConversationDeletion(conversation, current)).toThrow('未确认投递')
  })

  it('isolates a bounded unknown delivery by footprint and skips only its physical evidence', async () => {
    const make = (nativeSessionId: string, runId: string, archiveSessionId = nativeSessionId) => store.create(cwd, {
      target: { providerId: 'codex', continuationKey: 'identity' }, nativeSessionId,
      turns: [{ runId, archive: { sessionId: archiveSessionId }, items: [{ runId, itemId: 'user', contentHash: hash(runId) }], nativeItems: [] }]
    })
    const archive = async (id: string) => store.updateMetadata(id, (await store.read(id))!.revision, { kind: 'archive', archived: true })
    const unknown = await make('native-A', 'run-a')
    await store.begin(unknown.id, { expectedRevision: unknown.revision, commandId: 'unknown-command', runId: 'unknown-run',
      target: { providerId: 'codex', continuationKey: 'identity' }, payloadHash: hash('prompt'), items: [], selectedItems: [] })
    await store.settle(unknown.id, 'unknown-run', { status: 'unknown', reason: 'host restarted' }, [])
    const unresolved = await archive(unknown.id)
    const isolated = await archive((await make('native-B', 'run-b')).id)

    const ownPreview = planConversationDeletion(unresolved, [unresolved, isolated])
    expect(ownPreview.targets.every(target => target.sharedWith.includes(`uncertain:${unresolved.id}`))).toBe(true)
    const isolatedPreview = planConversationDeletion(isolated, [isolated, unresolved])
    expect(isolatedPreview.targets.every(target => target.sharedWith.length === 0)).toBe(true)
    await store.beginDeletion(isolated.id, isolated.revision, isolatedPreview.fingerprint)
    await expect(store.assertLegacyWriteAllowed({ providerId: 'codex', cwd, nativeSessionId: 'native-B' }, { ownerId: isolated.id }))
      .resolves.toBeUndefined()
  })

  it('retains overlapping and cross-profile evidence behind a bounded unknown delivery', async () => {
    const archive = async (id: string) => store.updateMetadata(id, (await store.read(id))!.revision, { kind: 'archive', archived: true })
    const unknown = await store.create(cwd, {
      target: { providerId: 'codex', continuationKey: 'identity' }, nativeSessionId: 'native-A',
      turns: [{ runId: 'run-a', archive: { sessionId: 'native-A' }, items: [{ runId: 'run-a', itemId: 'user', contentHash: hash('a') }], nativeItems: [] }]
    })
    await store.begin(unknown.id, { expectedRevision: unknown.revision, commandId: 'unknown-command', runId: 'unknown-run',
      target: { providerId: 'codex', continuationKey: 'identity' }, payloadHash: hash('prompt'), items: [], selectedItems: [] })
    await store.settle(unknown.id, 'unknown-run', { status: 'unknown', reason: 'host restarted' }, [])
    const unresolved = await archive(unknown.id)
    const alias = await archive((await store.create(cwd, {
      target: { providerId: 'codex', continuationKey: 'identity' }, nativeSessionId: 'native-C',
      turns: [{ runId: 'run-c', archive: { sessionId: 'native-A' }, items: [{ runId: 'run-c', itemId: 'user', contentHash: hash('c') }], nativeItems: [] }]
    })).id)
    const plan = planConversationDeletion(alias, [alias, unresolved], [{ providerId: 'codex', agentProfileId: 'named', cwd,
      sessionId: 'native-C', externalSessionId: 'native-C', preview: 'profile copy', ts: 1 }])
    expect(plan.targets.every(target => target.sharedWith.some(item => item.includes(unresolved.id)))).toBe(true)
    expect(plan.targets.every(target => target.sharedWith.includes('profile:named'))).toBe(true)
    await store.beginDeletion(alias.id, alias.revision, plan.fingerprint)
    await expect(store.assertLegacyWriteAllowed({ providerId: 'codex', cwd, nativeSessionId: 'native-A' }, { ownerId: alias.id }))
      .rejects.toThrow(/归属|未确认投递/)
  })

  it('keeps preview and beginDeletion consistent for terminal unknown, pending, and cross-workspace scope', async () => {
    const archive = async (id: string) => store.updateMetadata(id, (await store.read(id))!.revision, { kind: 'archive', archived: true })
    const terminal = await store.create(cwd, {
      target: { providerId: 'codex', continuationKey: 'identity' }, nativeSessionId: 'native-T',
      turns: [{ runId: 'run-t', archive: { sessionId: 'native-T' }, items: [{ runId: 'run-t', itemId: 'user', contentHash: hash('t') }], nativeItems: [] }]
    })
    await store.begin(terminal.id, { expectedRevision: terminal.revision, commandId: 'terminal-command', runId: 'terminal-run',
      target: { providerId: 'codex', continuationKey: 'identity' }, payloadHash: hash('terminal'), items: [], selectedItems: [] })
    await store.settle(terminal.id, 'terminal-run', { status: 'unknown', reason: 'host restarted' }, [])
    const unresolved = await archive(terminal.id)
    const terminalPlan = planConversationDeletion(unresolved, [unresolved])
    expect(terminalPlan.targets.every(target => target.sharedWith.includes(`uncertain:${unresolved.id}`))).toBe(true)
    await expect(store.beginDeletion(unresolved.id, unresolved.revision, terminalPlan.fingerprint)).resolves.toMatchObject({ deletion: { status: 'pending' } })

    const pending = await store.create(cwd, {
      target: { providerId: 'codex', continuationKey: 'pending' }, nativeSessionId: 'native-P',
      turns: [{ runId: 'run-p', archive: { sessionId: 'native-P' }, items: [{ runId: 'run-p', itemId: 'user', contentHash: hash('p') }], nativeItems: [] }]
    })
    await store.begin(pending.id, { expectedRevision: pending.revision, commandId: 'pending-command', runId: 'pending-run',
      target: { providerId: 'codex', continuationKey: 'pending' }, payloadHash: hash('pending'), items: [], selectedItems: [] })
    const inFlight = (await store.read(pending.id))!
    expect(() => planConversationDeletion({ ...inFlight, archivedAt: 1 }, [inFlight])).toThrow('投递仍未收敛')

    const unbounded = await store.create(cwd)
    await store.begin(unbounded.id, { expectedRevision: 0, commandId: 'unbounded-command', runId: 'run-o',
      target: { providerId: 'codex', continuationKey: 'unbounded' }, payloadHash: hash('unbounded'), items: [], selectedItems: [] })
    await store.settle(unbounded.id, 'run-o', { status: 'unknown', reason: 'host restarted' }, [])
    const open = await archive((await store.create(cwd, {
      target: { providerId: 'codex', continuationKey: 'open' }, nativeSessionId: 'native-O',
      turns: [{ runId: 'run-o', archive: { sessionId: 'native-O' }, items: [{ runId: 'run-o', itemId: 'user', contentHash: hash('o') }], nativeItems: [] }]
    })).id)
    const others = await store.list(cwd)
    expect(() => planConversationDeletion(open, others)).toThrow('同一 Provider')
    await expect(store.beginDeletion(open.id, open.revision, hash('open-delete'))).rejects.toThrow('同一 Provider')
  })


  it('keeps preview and resolved scope identical for a completed owner with an unresolved delivery', async () => {
    const archive = async (id: string) => store.updateMetadata(id, (await store.read(id))!.revision, { kind: 'archive', archived: true })
    const unknown = await store.create(cwd, {
      target: { providerId: 'codex', continuationKey: 'identity' }, nativeSessionId: 'native-A',
      turns: [{ runId: 'run-a', archive: { sessionId: 'native-A' }, items: [{ runId: 'run-a', itemId: 'user', contentHash: hash('a') }], nativeItems: [] }]
    })
    await store.begin(unknown.id, { expectedRevision: unknown.revision, commandId: 'unknown-command', runId: 'unknown-run',
      target: { providerId: 'codex', continuationKey: 'identity' }, payloadHash: hash('prompt'), items: [], selectedItems: [] })
    await store.settle(unknown.id, 'unknown-run', { status: 'unknown', reason: 'host restarted' }, [])
    const unresolved = await archive(unknown.id)
    const completed = { ...unresolved, deletion: { status: 'complete' as const, fingerprint: hash('delete'), result: success } }
    const alias = await archive((await store.create(cwd, {
      target: { providerId: 'codex', continuationKey: 'identity' }, nativeSessionId: 'native-C',
      turns: [{ runId: 'run-c', archive: { sessionId: 'native-A' }, items: [{ runId: 'run-c', itemId: 'user', contentHash: hash('c') }], nativeItems: [] }]
    })).id)
    const preview = planConversationDeletion(alias, [alias, completed])
    expect(preview.targets.every(target => target.sharedWith.includes(`uncertain:${unresolved.id}`))).toBe(true)
    const resolved = resolveConversationDeletionRuns(preview, () => ({ status: 'ready', conflicts: [], runIds: [] }), [completed])
    expect(resolved.fingerprint).toBe(preview.fingerprint)
    expect(resolved.targets.every(target => target.sharedWith.includes(`uncertain:${unresolved.id}`))).toBe(true)
  })

  it('allows an independent conversation when another has an unbound unknown turn followed by an accepted turn', async () => {
    const archive = async (id: string) => store.updateMetadata(id, (await store.read(id))!.revision, { kind: 'archive', archived: true })
    const a = await store.create(cwd)
    await store.begin(a.id, { expectedRevision: a.revision, commandId: 'first-unknown', runId: 'unknown-run',
      target: { providerId: 'codex', continuationKey: 'identity' }, payloadHash: hash('first'), items: [], selectedItems: [] })
    await store.settle(a.id, 'unknown-run', { status: 'unknown', reason: 'host_restarted' }, [])
    const afterUnknown = (await store.read(a.id))!
    const unknownBinding = afterUnknown.bindings.find(binding => binding.id === afterUnknown.turns[0].bindingId)!
    expect(unknownBinding.nativeSessionId).toBeUndefined()
    await store.begin(a.id, { expectedRevision: afterUnknown.revision, commandId: 'second-accepted', runId: 'run-a2',
      target: { providerId: 'codex', continuationKey: 'identity' }, payloadHash: hash('second'), items: [], selectedItems: [] })
    await store.settle(a.id, 'run-a2', { status: 'accepted', nativeSessionId: 'native-A', outcome: 'completed', nativeItems: [] },
      [], { sessionId: 'native-A' })
    const archivedA = await archive(a.id)
    const c = await archive((await store.create(cwd, {
      target: { providerId: 'codex', continuationKey: 'identity' }, nativeSessionId: 'native-B',
      turns: [{ runId: 'run-b', archive: { sessionId: 'native-B' }, items: [{ runId: 'run-b', itemId: 'user', contentHash: hash('b') }], nativeItems: [] }]
    })).id)

    const previewC = planConversationDeletion(c, [c, archivedA])
    expect(previewC.targets.every(target => target.sharedWith.length === 0)).toBe(true)
    await store.beginDeletion(c.id, c.revision, previewC.fingerprint)
    await expect(store.assertLegacyWriteAllowed({ providerId: 'codex', cwd, nativeSessionId: 'native-B' }, { ownerId: c.id }))
      .resolves.toBeUndefined()
    const previewA = planConversationDeletion(archivedA, [archivedA, c])
    expect(previewA.targets.some(target => target.sharedWith.includes(`uncertain:${archivedA.id}`))).toBe(true)
  })

  it('does not publish a deletion fence when durable intent publication fails', async () => {
    const conversation = await seed('native')
    vi.spyOn(io, 'writeJsonAtomic').mockRejectedValueOnce(new Error('disk failure'))
    await expect(store.beginDeletion(conversation.id, 0, hash('delete'))).rejects.toThrow('disk failure')
    expect((await new ConversationStore(userData).read(conversation.id))?.deletion).toBeUndefined()
  })

  it('scrubs a submitted prompt from the deletion tombstone', async () => {
    const conversation = await seed('native')
    const path = join(userData, 'conversations', `${conversation.id}.json`)
    const raw = JSON.parse(await readFile(path, 'utf8')) as { turns: Array<{ submittedPrompt?: string }> }
    raw.turns[0].submittedPrompt = 'why is the icon like this'
    await writeFile(path, `${JSON.stringify(raw)}\n`)
    const loaded = await store.read(conversation.id)
    expect(loaded?.turns[0]).toMatchObject({ submittedPrompt: 'why is the icon like this' })
    await store.beginDeletion(conversation.id, loaded!.revision, hash('scrub-prompt'))
    await store.finishDeletion(conversation.id, hash('scrub-prompt'), success)
    expect(await readFile(path, 'utf8')).not.toContain('why is the icon like this')
  })

  it('hides tombstones from the catalog and refuses body reads, sends, and runtime preparation', async () => {
    const conversation = await seed('native')
    const loadItemText = vi.fn(async () => 'must not load')
    const resolveContinuationKey = vi.fn(async () => 'identity')
    const service = new ConversationService({ store, resolveContinuationKey, loadItemText, supportsHistoricalInput: () => true, startAppRun: vi.fn() })
    await store.beginDeletion(conversation.id, 0, hash('delete'))
    await store.finishDeletion(conversation.id, hash('delete'), success)
    expect(await service.list(cwd)).toEqual([])
    expect((await service.read(conversation.id)).turns).toEqual([])
    await expect(service.readItem(conversation.id, conversation.turns[0].items[0])).rejects.toThrow('正文不可用')
    await expect(service.send({ conversationId: conversation.id, expectedRevision: 0, providerId: 'codex',
      expectedContinuationKey: 'identity', commandId: 'deleted-command', prompt: 'never execute',
      selectedItems: [], })).resolves.toEqual({
      status: 'not_sent', reason: '统一对话正在删除或已删除，不能发送'
    })
    expect(loadItemText).not.toHaveBeenCalled()
    expect(resolveContinuationKey).not.toHaveBeenCalled()
  })
})

describe('private frozen handoff deletion', () => {
  it('removes only the owned conversation directory and leaves workspace files untouched', async () => {
    const conversation = await seed('native')
    const target = cachePath(conversation)
    await mkdir(target, { recursive: true })
    await mkdir(join(cwd, 'notes'))
    await writeFile(join(target, 'body'), 'private context')
    await writeFile(join(cwd, 'notes', 'kept.md'), 'keep')
    await deleteConversationHistory(userData, conversation)
    await expect(readFile(join(target, 'body'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(cwd, 'notes', 'kept.md'), 'utf8')).toBe('keep')
    await expect(deleteConversationHistory(userData, conversation)).resolves.toBeUndefined()
  })

  it.each(['parent', 'conversation'])('refuses a %s symlink instead of deleting its canonical target', async kind => {
    const conversation = await seed('native')
    const outside = join(directory, 'keep')
    await mkdir(outside)
    await writeFile(join(outside, 'marker'), 'do not remove')
    const parent = join(userData, 'conversation-history-v1')
    if (kind === 'conversation') await mkdir(parent)
    await symlink(outside, kind === 'parent' ? parent : cachePath(conversation))
    await expect(deleteConversationHistory(userData, conversation)).rejects.toThrow('拒绝删除')
    expect(await readFile(join(outside, 'marker'), 'utf8')).toBe('do not remove')
  })
})
