import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPiAdapter } from './pi'
import { withFixture } from './pi-test-fixture'
import { piExtensionEnv, piHistoryAuthority, piMayReuse, piSessionReadyTag } from './pi-history-authority'
import { ORCHESTRATION_SERVER_NAME } from './orchestration-injection'
import { prepareOrchestrationInjection } from './orchestration-injection'
import type { HistoryReaderConnection } from '../conversation-history-reader'

const CREDENTIAL = 'd'.repeat(64)
const URL = 'http://127.0.0.1:43219/mcp'

const reader: HistoryReaderConnection = { url: 'http://127.0.0.1:1/mcp', token: 'legacy-token', snapshotId: 'snap-1' }

async function sessionInjection(credential = CREDENTIAL) {
  return prepareOrchestrationInjection({
    providerId: 'pi',
    providerSessionKey: 'provider-a',
    url: URL,
    credential,
    revoke: () => 0
  })
}

describe('Pi launch authority', () => {
  it('keeps a session-scoped process reusable even when the run has history', async () => {
    expect(piMayReuse({ orchestration: await sessionInjection(), historyReader: reader })).toBe(true)
    expect(piMayReuse({ orchestration: await sessionInjection() })).toBe(true)
  })

  it('does not pool a process that holds only the per-run reader', () => {
    expect(piMayReuse({ historyReader: reader })).toBe(false)
    expect(piMayReuse({})).toBe(true)
  })

  it('derives one stable readiness tag per credential without exposing it', async () => {
    const first = piHistoryAuthority({ orchestration: await sessionInjection() })
    const second = piHistoryAuthority({ orchestration: await sessionInjection() })
    const other = piHistoryAuthority({ orchestration: await sessionInjection('e'.repeat(64)) })

    expect(first).toMatchObject({ url: URL, token: CREDENTIAL })
    expect(first!.snapshotId).toBe(second!.snapshotId)
    expect(other!.snapshotId).not.toBe(first!.snapshotId)
    expect(first!.snapshotId).toBe(piSessionReadyTag(CREDENTIAL))
    expect(first!.snapshotId).toHaveLength(12)
    expect(CREDENTIAL.includes(first!.snapshotId)).toBe(false)
    expect(first!.snapshotId).not.toContain(CREDENTIAL)
  })

  it('falls back to the run reader when no session injection exists', () => {
    expect(piHistoryAuthority({ historyReader: reader })).toBe(reader)
    expect(piHistoryAuthority({})).toBeUndefined()
  })

  it('reuses the actual session process only while launch authority matches', async () => {
    await withFixture(async (profile, cwd) => {
      const adapter = createPiAdapter({
        listProfiles: async () => [profile], resolveProfile: async () => profile,
        historyExtensionPath: join(process.cwd(), 'resources', 'scry-history', 'pi-history-reader.mjs')
      })
      writeFileSync(join(cwd, 'history-ready'), '')
      const turn = async (runId: string, resume?: string, credential?: string) => adapter.run({
        runId, prompt: runId, cwd, resume, agentProfileId: profile.id, attachments: [],
        permissionMode: 'full_access', emit: () => {},
        orchestration: credential ? await sessionInjection(credential) : undefined
      }).promise
      const starts = () => readFileSync(join(cwd, 'fixture-starts'), 'utf8').trim().split('\n')
      try {
        const first = await turn('first', undefined, CREDENTIAL)
        expect(first.status).toBe('completed')
        const session = first.externalSessionId
        expect(session).toBeTruthy()
        await expect(turn('second', session, CREDENTIAL)).resolves.toMatchObject({ status: 'completed', externalSessionId: session })
        expect(starts()).toHaveLength(1)
        await expect(turn('rotated', session, 'e'.repeat(64))).resolves.toMatchObject({ status: 'completed' })
        expect(starts()).toHaveLength(2)
        await expect(turn('removed', session)).resolves.toMatchObject({ status: 'completed' })
        expect(starts()).toHaveLength(3)
      } finally {
        await adapter.dispose?.()
      }
    })
  }, 20_000)

  it('forwards the full orchestration env contract, including the server group, to the extension', async () => {
    const injection = await sessionInjection()
    expect(piExtensionEnv(piHistoryAuthority({ orchestration: injection })!, injection)).toEqual({
      ...injection.env(), SCRY_HISTORY_READER_SNAPSHOT: piSessionReadyTag(CREDENTIAL)
    })
    expect(injection.env().SCRY_MCP_GROUP).toBe(ORCHESTRATION_SERVER_NAME)
  })

  it('launches the extension with the credential in the environment, never in argv', async () => {
    await withFixture(async (profile, cwd) => {
      const adapter = createPiAdapter({
        listProfiles: async () => [profile],
        resolveProfile: async () => profile,
        historyExtensionPath: join(process.cwd(), 'resources', 'scry-history', 'pi-history-reader.mjs')
      })
      // The fixture only exposes the readiness command when the run may read history.
      writeFileSync(join(cwd, 'history-ready'), '')
      const handle = adapter.run({
        runId: 'session-tools',
        prompt: 'hello',
        cwd,
        agentProfileId: profile.id,
        attachments: [],
        permissionMode: 'full_access',
        emit: () => {},
        orchestration: await sessionInjection()
      })
      await handle.promise

      const launch = JSON.parse(readFileSync(join(cwd, 'history-launch.json'), 'utf8')) as {
        args: string[]
        snapshotId: string
        sessionChannel: boolean
      }
      expect(launch.sessionChannel).toBe(true)
      expect(launch.args.join(' ')).toContain('--extension')
      expect(launch.args.join(' ')).not.toContain(CREDENTIAL)
      expect(launch.snapshotId).toBe(piSessionReadyTag(CREDENTIAL))
    })
  }, 20_000)
})
