import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  memoryHistoryReaderSource,
  openConversationHistoryReader,
  type HistoryReaderItem
} from '../../../main/conversation-history-reader'
import { readFrozenHistory } from '../../../main/providers/smoke-history-reader'
import { startMcpBaseServer, type McpBaseServer } from '../base-server'
import { createSessionCredentialRegistry } from '../session-credential-registry'
import { createToolGroupRegistry } from '../tool-group'
import { createHistoryGroup, createHistorySnapshotStore } from './history'

const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')
const RUN = 'run-migration'

const items: HistoryReaderItem[] = [
  { ref: { runId: RUN, itemId: 'user', contentHash: hash('first body ✓') }, text: 'first body ✓' },
  { ref: { runId: RUN, itemId: 'assistant', contentHash: hash('middle body '.repeat(200)) }, text: 'middle body '.repeat(200) },
  { ref: { runId: RUN, itemId: 'user', contentHash: hash('last body 🚀') }, text: 'last body 🚀' }
].map((item, index) => ({
  ...item,
  ref: { ...item.ref, itemId: index === 1 ? 'assistant' : 'user' }
}))

const directories: string[] = []
const servers: McpBaseServer[] = []

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

async function readsFile(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'scry-history-migration-'))
  directories.push(directory)
  return join(directory, 'reads.jsonl')
}

async function baseConnection(snapshotId: string): Promise<{ url: string; token: string; snapshotId: string }> {
  const credentials = createSessionCredentialRegistry()
  const groups = createToolGroupRegistry()
  const snapshots = createHistorySnapshotStore()
  groups.register(createHistoryGroup(snapshots))
  const source = memoryHistoryReaderSource(items)
  snapshots.keep(RUN, { snapshotId, source })
  const { credential } = credentials.issue({
    sessionKey: 'session-a',
    providerSessionKey: 'provider-a',
    providerId: 'codex',
    groups: ['history.read']
  })
  const server = await startMcpBaseServer({
    credentials,
    groups,
    resolveCaller: ({ credentialHash }) => {
      const record = credentials.resolve(credential)
      return record && record.credentialHash === credentialHash
        ? {
            ok: true,
            caller: { sessionKey: 'session-a', providerSessionKey: 'provider-a', providerId: 'codex', grantId: 'grant-1', runId: RUN, hop: 0 },
            groups: record.groups
          }
        : { ok: false, code: 'unknown_credential' }
    }
  })
  servers.push(server)
  return { url: server.url, token: credential, snapshotId }
}

describe('history retrieval migration', () => {
  it('answers the same smoke from the per-run reader and from the shared base server', async () => {
    const legacy = await openConversationHistoryReader(memoryHistoryReaderSource(items))
    const legacyFile = await readsFile()
    const baseFile = await readsFile()

    await readFrozenHistory(legacy.connection, RUN, legacyFile)
    await readFrozenHistory(await baseConnection(legacy.connection.snapshotId), RUN, baseFile)

    expect(await readFile(baseFile, 'utf8')).toBe(await readFile(legacyFile, 'utf8'))
    await legacy.close()
  })

  it('fails the same smoke when the served text does not match the frozen hash', async () => {
    const tampered = memoryHistoryReaderSource(items)
    const base = await baseConnection('snapshot-tampered')
    const original = tampered.read
    const source = { ...tampered, read: async (id: string, offset: number) => ({ ...await original(id, offset), text: 'wrong' }) }
    const snapshots = createHistorySnapshotStore()
    snapshots.keep(RUN, { snapshotId: base.snapshotId, source })
    const groups = createToolGroupRegistry()
    groups.register(createHistoryGroup(snapshots))
    const credentials = createSessionCredentialRegistry()
    const { credential } = credentials.issue({
      sessionKey: 'session-a', providerSessionKey: 'provider-a', providerId: 'codex', groups: ['history.read']
    })
    const server = await startMcpBaseServer({
      credentials,
      groups,
      resolveCaller: ({ credentialHash }) => {
        const record = credentials.resolve(credential)
        return record && record.credentialHash === credentialHash
          ? {
              ok: true,
              caller: { sessionKey: 'session-a', providerSessionKey: 'provider-a', providerId: 'codex', grantId: 'grant-1', runId: RUN, hop: 0 },
              groups: record.groups
            }
          : { ok: false, code: 'unknown_credential' }
      }
    })
    servers.push(server)

    await expect(readFrozenHistory({ url: server.url, token: credential, snapshotId: base.snapshotId }, RUN, await readsFile()))
      .rejects.toThrow(/frozen hash/)
  })
})
