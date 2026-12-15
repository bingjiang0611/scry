import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ConversationStore } from './conversation-store'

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
})
