import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { createSessionCredentialRegistry } from './session-credential-registry'
import { createToolGroupRegistry } from './tool-group'
import { startSessionInjectionHost, type SessionInjectionHost } from './session-injection-host'
import { createHistoryGroup, createHistorySnapshotStore } from './groups/history'
import { createHistorySnapshotRouter } from './history-snapshots'
import { historyReaderTool, type HistoryReaderItem } from '../../main/conversation-history-reader'

const hosts: SessionInjectionHost[] = []

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()))
})

const items = (count: number): HistoryReaderItem[] =>
  Array.from({ length: count }, (_, index) => {
    const text = `line ${index + 1}`
    return {
      ref: {
        runId: 'r1',
        itemId: index % 2 === 0 ? 'user' : 'assistant',
        contentHash: createHash('sha256').update(text).digest('hex')
      },
      text
    }
  })

/**
 * The second turn of one Codex thread: same credential, new run. The endpoint must answer from
 * the run that is live now, not from the snapshot the first turn froze.
 */
describe('the second run of one Provider session', () => {
  it('reads the second run snapshot with the credential the first run used', async () => {
    const credentials = createSessionCredentialRegistry()
    const groups = createToolGroupRegistry()
    const snapshots = createHistorySnapshotStore()
    groups.register(createHistoryGroup(snapshots))
    const router = createHistorySnapshotRouter(snapshots)
    const probes = new Map<string, string>()
    const live = { runId: 'run-1' }

    const started = await startSessionInjectionHost({
      credentials,
      groups,
      privateRoot: tmpdir(),
      resolveCaller: ({ credentialHash }) => {
        for (const credential of probes.values()) {
          const record = credentials.resolve(credential)
          if (record && record.credentialHash === credentialHash) {
            return {
              ok: true,
              caller: {
                sessionKey: record.sessionKey,
                providerSessionKey: record.providerSessionKey,
                providerId: record.providerId,
                runId: live.runId,
                hop: 0,
                grantId: ''
              },
              groups: record.groups
            }
          }
        }
        return { ok: false, code: 'unknown_credential' }
      }
    })
    hosts.push(started)

    const injection = await started.ensure({
      sessionKey: 'conversation-1',
      providerSessionKey: 'provider-a',
      providerId: 'codex',
      groups: ['history.read']
    })
    probes.set('provider-a', injection!.credential)

    const read = async (): Promise<{ snapshotId?: string; totalItems?: number; itemRoles?: string[]; isError?: boolean; text: string }> => {
      const response = await fetch(started.url!, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${injection!.credential}` },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: historyReaderTool.name, arguments: {} }
        })
      })
      const body = await response.json() as { result?: { content?: { text?: string }[]; isError?: boolean } }
      const text = body.result?.content?.[0]?.text ?? ''
      const parsed = text.startsWith('{')
        ? JSON.parse(text) as { snapshotId?: string; totalItems?: number; items?: { role?: string }[] }
        : undefined
      return {
        ...(body.result?.isError ? { isError: true } : {}),
        text,
        ...(parsed
          ? {
              snapshotId: parsed.snapshotId,
              ...(parsed.totalItems === undefined ? {} : { totalItems: parsed.totalItems }),
              ...(parsed.items ? { itemRoles: parsed.items.map((item) => item.role ?? '') } : {})
            }
          : {})
      }
    }

    expect(router.keep('provider-a', { runId: 'run-1', snapshotId: 'snap-1', items: items(3) })).toBe(true)
    const firstRead = await read()
    expect(firstRead.snapshotId).toBe('snap-1')
    expect(firstRead.totalItems).toBe(3)

    expect(router.keep('provider-a', { runId: 'run-2', snapshotId: 'snap-2', items: items(4) })).toBe(true)
    live.runId = 'run-2'
    const secondRead = await read()
    expect(secondRead.snapshotId).toBe('snap-2')
    expect(secondRead.totalItems).toBe(4)
    expect(secondRead.itemRoles).toEqual(['user', 'assistant', 'user', 'assistant'])

    // The replaced run keeps nothing: only the live run is answerable.
    live.runId = 'run-1'
    expect((await read()).isError).toBe(true)
    live.runId = 'run-2'

    router.release('provider-a')
    const released = await read()
    expect(released.isError).toBe(true)
    expect(released.text).toBe('Frozen history is not available for this run')
  })
})
