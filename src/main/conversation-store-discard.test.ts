import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createDelegatedConversation } from './conversation-lifecycle'
import { ConversationStore } from './conversation-store'

const DELEGATION = {
  taskId: '11111111-1111-4111-8111-111111111111',
  parentSessionKey: 'parent-session',
  parentRunId: 'parent-run',
  commandId: 'session-delegation:command-1',
  intentHash: 'b'.repeat(64),
  providerId: 'claude' as const,
  agentProfileId: null,
  permissionMode: 'default' as const
}

let root: string
let userData: string
let cwd: string
let store: ConversationStore

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'scry-conversation-discard-'))
  userData = join(root, 'user-data')
  cwd = join(root, 'workspace')
  await mkdir(userData)
  await mkdir(cwd)
  store = new ConversationStore(userData)
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

describe('discardEmpty', () => {
  it('removes an unsent empty conversation and reports a missing id as false', async () => {
    const conversation = await store.create(cwd)
    expect(await readdir(join(userData, 'conversations'))).toEqual([`${conversation.id}.json`])
    await expect(store.discardEmpty(conversation.id)).resolves.toBe(true)
    await expect(readdir(join(userData, 'conversations'))).resolves.toEqual([])
    await expect(store.discardEmpty(conversation.id)).resolves.toBe(false)
  })

  it('keeps a conversation that already recorded a turn or binding', async () => {
    const conversation = await store.create(cwd)
    await store.begin(conversation.id, {
      expectedRevision: conversation.revision, commandId: 'command-1', runId: 'run-1',
      target: { providerId: 'codex', continuationKey: 'continuation-1' },
      payloadHash: 'a'.repeat(64), items: [], selectedItems: []
    })
    await expect(store.discardEmpty(conversation.id)).resolves.toBe(false)
    expect(await store.read(conversation.id)).not.toBeNull()
    expect(await readdir(join(userData, 'conversations'))).toEqual([`${conversation.id}.json`])
  })

  it('keeps a freshly published delegated conversation with no turns or bindings', async () => {
    const id = '22222222-2222-4222-8222-222222222222'
    const { created } = await createDelegatedConversation(store, { id, cwd, title: '委派子对话', delegation: DELEGATION })
    expect(created).toBe(true)
    await expect(store.discardEmpty(id)).resolves.toBe(false)
    const readBack = await new ConversationStore(userData).read(id)
    expect(readBack?.delegation).toEqual(DELEGATION)
    expect(readBack?.turns).toEqual([])
    expect(await readdir(join(userData, 'conversations'))).toEqual([`${id}.json`])
  })

  it('discards only an untouched matching draft through explicit delegation cleanup', async () => {
    const id = '33333333-3333-4333-8333-333333333333'
    await createDelegatedConversation(store, { id, cwd, title: '失败委派草稿', delegation: DELEGATION })
    await expect(store.discardDelegationDraft(id, { taskId: DELEGATION.taskId, commandId: 'session-delegation:other' })).resolves.toBe(false)
    expect(await store.read(id)).not.toBeNull()
    await expect(store.discardDelegationDraft(id, { taskId: '44444444-4444-4444-8444-444444444444', commandId: DELEGATION.commandId })).resolves.toBe(false)
    expect(await store.read(id)).not.toBeNull()
    await store.updateMetadata(id, 0, { kind: 'rename', title: '用户改过的草稿' })
    await expect(store.discardDelegationDraft(id, { taskId: DELEGATION.taskId, commandId: DELEGATION.commandId })).resolves.toBe(false)
    expect((await store.read(id))?.title).toBe('用户改过的草稿')

    const untouchedId = '55555555-5555-4555-8555-555555555555'
    const untouchedDelegation = { ...DELEGATION, commandId: 'session-delegation:command-2' }
    await createDelegatedConversation(store, { id: untouchedId, cwd, title: '未改动的失败草稿', delegation: untouchedDelegation })
    await expect(store.discardDelegationDraft(untouchedId, { taskId: untouchedDelegation.taskId, commandId: untouchedDelegation.commandId })).resolves.toBe(true)
    await expect(store.read(untouchedId)).resolves.toBeNull()
    await expect(store.discardDelegationDraft(untouchedId, { taskId: untouchedDelegation.taskId, commandId: untouchedDelegation.commandId })).resolves.toBe(false)
  })
})

describe('createDelegatedConversation', () => {
  const seed = (id: string, delegation = DELEGATION, title = '委派子对话') => ({ id, cwd, title, delegation })

  it('creates a missing reservation and reuses a same-origin active retry', async () => {
    const id = '66666666-6666-4666-8666-666666666666'
    const first = await createDelegatedConversation(store, seed(id))
    expect(first.created).toBe(true)
    expect(first.conversation).toMatchObject({ id, revision: 0, delegation: DELEGATION, turns: [], bindings: [] })
    const retry = await createDelegatedConversation(store, seed(id))
    expect(retry.created).toBe(false)
    expect(retry.conversation).toEqual(first.conversation)
    expect(await readdir(join(userData, 'conversations'))).toEqual([`${id}.json`])
  })

  it.each(['pending', 'complete'] as const)('refuses a %s deletion tombstone instead of reviving it', async (status) => {
    const id = status === 'pending' ? '77777777-7777-4777-8777-777777777777' : '88888888-8888-4888-8888-888888888888'
    await createDelegatedConversation(store, seed(id))
    await store.updateMetadata(id, 0, { kind: 'archive', archived: true })
    await store.beginDeletion(id, 1, 'f'.repeat(64))
    if (status === 'complete') await store.finishDeletion(id, 'f'.repeat(64), { ok: true, deleted: [], retained: [], failed: [] })
    const tombstone = await store.read(id)
    expect(tombstone?.deletion?.status).toBe(status)
    await expect(createDelegatedConversation(store, seed(id)))
      .rejects.toThrow('委派建档冲突：委派对话正在删除或已删除，不能复用')
    expect(await store.read(id)).toEqual(tombstone)
    await expect(store.discardDelegationDraft(id, { taskId: DELEGATION.taskId, commandId: DELEGATION.commandId })).resolves.toBe(false)
    expect(await store.read(id)).toEqual(tombstone)
  })

  it('rejects other origins and non-delegated files without overwriting them', async () => {
    const id = '99999999-9999-4999-8999-999999999999'
    await createDelegatedConversation(store, seed(id))
    const active = await store.read(id)
    await expect(createDelegatedConversation(store, seed(id, { ...DELEGATION, intentHash: 'c'.repeat(64) })))
      .rejects.toThrow('委派建档冲突：文件已存在但不是同一委派来源')
    expect(await store.read(id)).toEqual(active)

    const externalId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const external = store.checked({ version: 1, id: externalId, cwd: await realpath(cwd), revision: 0, title: '外部会话', bindings: [], turns: [] })
    await store.persist(external)
    await expect(createDelegatedConversation(store, seed(externalId)))
      .rejects.toThrow('委派建档冲突：文件已存在但不是同一委派来源')
    expect(await store.read(externalId)).toEqual(external)
  })

  it('rejects a duplicate command id on another file and rebuilds after explicit draft cleanup', async () => {
    const firstId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const otherId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    await createDelegatedConversation(store, seed(firstId))
    await expect(createDelegatedConversation(store, seed(otherId)))
      .rejects.toThrow('委派命令冲突：已有其他文件使用同一建档命令')
    expect(await store.read(otherId)).toBeNull()
    expect(await readdir(join(userData, 'conversations'))).toEqual([`${firstId}.json`])

    await expect(store.discardDelegationDraft(firstId, { taskId: DELEGATION.taskId, commandId: DELEGATION.commandId })).resolves.toBe(true)
    expect(await store.read(firstId)).toBeNull()
    const rebuilt = await createDelegatedConversation(store, seed(firstId))
    expect(rebuilt.created).toBe(true)
    expect(rebuilt.conversation).toMatchObject({ id: firstId, revision: 0, delegation: DELEGATION })
    expect(rebuilt.conversation.deletion).toBeUndefined()
  })
})
