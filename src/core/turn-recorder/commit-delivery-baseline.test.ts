import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleRecorderHook, drainRecorderDelivery, recoverRecorder } from './recorder.js'
import { commitNotificationStatus, drainCommitNotifications, listRecords, readHealth, redeliverLatestCommitNotification, retryCommitNotifications, stableHash } from './store.js'
import { saveOutcome } from './commit-delivery-ledger.js'
import { COMMIT_NOTIFICATION_MAX_FAILURES, commitHookStatePath, publishDeadLetter } from './commit-delivery-state.js'

const faults = vi.hoisted(() => ({ write: null as null | ((path: string) => boolean) }))
vi.mock('./io.js', async importOriginal => {
  const actual = await importOriginal<typeof import('./io.js')>()
  return {
    ...actual,
    writeJsonAtomic: async (path: string, value: unknown, options?: { sync?: boolean }) => {
      if (faults.write?.(path)) throw new Error(`injected write failure: ${path}`)
      await actual.writeJsonAtomic(path, value, options)
    }
  }
})

const baselineWrite = (path: string) => path.includes(`${sep}notifications${sep}commit-hooks${sep}`) && path.endsWith('.json')
const recordWrite = (path: string) => new RegExp(`${sep}records${sep}\\d{20}-[a-f0-9]+\\.json$`).test(path)

const roots: string[] = []
afterEach(async () => {
  faults.write = null
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

interface Fixture {
  root: string
  dataRoot: string
  calls: string
  blocked: string
  env: NodeJS.ProcessEnv
  noHook: NodeJS.ProcessEnv
  readCalls: () => Promise<number[]>
  at: (fingerprint: string) => NodeJS.ProcessEnv
  latest: () => Promise<number>
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'scry-delivery-baseline-'))
  roots.push(root)
  const dataRoot = join(root, '.scry')
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1, enabled: true, workspaceId: 'delivery-baseline',
    capture: { prompt: true, assistant: true, diff: false, toolOutput: 'summary', hooks: true }
  }))
  const calls = join(root, 'calls.jsonl')
  const blocked = join(root, 'blocked.json')
  const hook = join(root, 'receiver.cjs')
  await writeFile(blocked, '[]')
  await writeFile(hook, `#!${process.execPath}
const fs = require('node:fs')
const n = JSON.parse(fs.readFileSync(0, 'utf8'))
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(n.sequence) + '\\n')
process.exit(JSON.parse(fs.readFileSync(${JSON.stringify(blocked)}, 'utf8')).includes(n.sequence) ? 1 : 0)
`)
  await chmod(hook, 0o700)
  const base = { HOME: root, XDG_STATE_HOME: join(root, 'state'), SCRY_GRANT_DIR: join(root, 'grants') }
  const env = { ...base, SCRY_RECORDER_COMMIT_HOOK: hook, SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT: 'policy-v1' }
  return {
    root, dataRoot, calls, blocked, env,
    noHook: base,
    at: (fingerprint: string) => ({ ...env, SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT: fingerprint }),
    readCalls: async () => {
      const text = await readFile(calls, 'utf8').catch(() => '')
      return text.trim() === '' ? [] : text.trim().split('\n').map(Number)
    },
    latest: async () => (await listRecords(dataRoot)).at(-1)?.sequence ?? 0
  }
}

async function commitTurn(f: Fixture, turn: number, env: NodeJS.ProcessEnv, deliver: boolean): Promise<void> {
  for (const event of ['UserPromptSubmit', 'Stop']) {
    await handleRecorderHook({
      workspace: f.root, provider: 'pi', event, env, deferDelivery: !deliver,
      payload: { session_id: 'session', turn_id: `turn-${turn}`, prompt: 'fixture', assistant_response: 'done' }
    })
  }
}

async function pump(f: Fixture, env: NodeJS.ProcessEnv): Promise<void> {
  await drainCommitNotifications(f.dataRoot, env)
}

describe('commit delivery baseline', () => {
  it('delivers the first record of a fresh workspace', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.env, true)

    expect(await f.readCalls()).toEqual([1])
    expect(await commitNotificationStatus(f.dataRoot, f.env)).toMatchObject({ ackedThrough: 1, notifyBacklog: 0 })
  }, 20_000)

  it('writes the baseline before the record is visible, so a crash cannot skip a committed record', async () => {
    const f = await fixture()
    faults.write = recordWrite
    await expect(commitTurn(f, 1, f.env, true)).rejects.toThrow(/injected write failure/)
    faults.write = null

    expect(await listRecords(f.dataRoot)).toEqual([])
    await expect(commitNotificationStatus(f.dataRoot, f.env)).resolves.toMatchObject({ ackedThrough: 0, notifyBacklog: 0 })

    await commitTurn(f, 2, f.env, true)
    expect(await f.readCalls()).toEqual([2, 3])
    await expect(commitNotificationStatus(f.dataRoot, f.env)).resolves.toMatchObject({ ackedThrough: 3, notifyBacklog: 0 })
  }, 20_000)

  it('delivers the earlier unacked record when the crash lands between the adopted baseline and the new record', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.env, false)
    expect(await f.readCalls()).toEqual([])
    await expect(commitNotificationStatus(f.dataRoot, f.env)).resolves.toMatchObject({ ackedThrough: 0, notifyBacklog: 1 })

    faults.write = recordWrite
    await expect(commitTurn(f, 2, f.at('policy-v2'), true)).rejects.toThrow(/injected write failure/)
    faults.write = null
    await expect(commitNotificationStatus(f.dataRoot, f.at('policy-v2'))).resolves.toMatchObject({ ackedThrough: 0 })

    await pump(f, f.at('policy-v2'))
    expect(await f.readCalls()).toEqual([1])
    expect((await commitNotificationStatus(f.dataRoot, f.at('policy-v2'))).ackedThrough).toBeGreaterThanOrEqual(1)
  }, 20_000)

  it('reports a failed baseline and still commits the turn on the next recovery', async () => {
    const f = await fixture()
    faults.write = baselineWrite
    await expect(commitTurn(f, 1, f.env, false)).rejects.toThrow(/injected write failure/)
    faults.write = null

    expect(await listRecords(f.dataRoot)).toEqual([])
    const failed = await readHealth(f.dataRoot)
    expect(failed.lastError?.message).toMatch(/injected write failure/)
    expect(failed.droppedEvents).toBeGreaterThan(0)
    expect(await readFile(join(f.dataRoot, 'logs', 'recorder.log'), 'utf8')).toMatch(/ERROR .*injected write failure/)

    await recoverRecorder(f.root, f.env)
    await pump(f, f.env)
    expect(await f.latest()).toBe(2)
    expect(await f.readCalls()).toEqual([2])
    await expect(commitNotificationStatus(f.dataRoot, f.env)).resolves.toMatchObject({ ackedThrough: 2, notifyBacklog: 0 })
  }, 30_000)

  it('continues past an unreadable previous ledger and does not adopt its delivery results', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.at('policy-old'), false)
    const corrupt = join(f.dataRoot, 'notifications', 'delivery-outcomes',
      stableHash('policy-old'), '00000000000000000099.json')
    await mkdir(dirname(corrupt), { recursive: true })
    await writeFile(corrupt, '{')

    await commitTurn(f, 2, f.at('policy-new'), true)
    expect(await f.readCalls()).toEqual([1, 2])
    await expect(commitNotificationStatus(f.dataRoot, f.at('policy-new')))
      .resolves.toMatchObject({ ackedThrough: 2, notifyBacklog: 0 })
    expect((await readHealth(f.dataRoot)).deliveryBaselineFailures).toBe(1)
    expect(await readFile(join(f.dataRoot, 'logs', 'recorder.log'), 'utf8')).toMatch(/delivery baseline adoption failed/)
    expect((await commitNotificationStatus(f.dataRoot, f.at('policy-new'))).deadLetterCount).toBeUndefined()
  }, 30_000)

  it('falls back to the new sequence minus one when the previous position cannot be read', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.at('policy-old'), false)
    await writeFile(commitHookStatePath(f.dataRoot, 'policy-old'), '{')

    await commitTurn(f, 2, f.at('policy-new'), true)
    expect(await f.readCalls()).toEqual([2])
    await expect(commitNotificationStatus(f.dataRoot, f.at('policy-new')))
      .resolves.toMatchObject({ ackedThrough: 2, notifyBacklog: 0 })
    expect((await readHealth(f.dataRoot)).deliveryBaselineFailures).toBe(1)
    expect(await readFile(join(f.dataRoot, 'logs', 'recorder.log'), 'utf8')).toMatch(/delivery baseline adoption failed/)
  }, 30_000)

  it('keeps committing with contiguous sequences while the current checkpoint is unreadable', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.env, true)
    expect(await f.readCalls()).toEqual([1])
    const fingerprint = f.env.SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT!
    await writeFile(commitHookStatePath(f.dataRoot, fingerprint), '{')

    await commitTurn(f, 2, f.env, false)
    await commitTurn(f, 3, f.env, false)
    await commitTurn(f, 4, f.env, false)
    expect((await listRecords(f.dataRoot)).map(record => record.sequence)).toEqual([1, 2, 3, 4])
    expect(await f.readCalls()).toEqual([1])
    await expect(drainCommitNotifications(f.dataRoot, f.env))
      .resolves.toMatchObject({ delivered: 0, pending: null, checkpointUnreadable: true })

    expect((await readHealth(f.dataRoot)).deliveryCheckpointFailures).toBe(3)
    const log = await readFile(join(f.dataRoot, 'logs', 'recorder.log'), 'utf8')
    expect(log.match(/delivery checkpoint is unreadable/g) ?? []).toHaveLength(1)
    expect(await readFile(commitHookStatePath(f.dataRoot, fingerprint), 'utf8')).toBe('{')
  }, 30_000)

  it('resumes the stopped backlog after the checkpoint is repaired, without replaying confirmed history', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.env, true)
    const fingerprint = f.env.SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT!
    await writeFile(commitHookStatePath(f.dataRoot, fingerprint), '{')
    await commitTurn(f, 2, f.env, false)
    await commitTurn(f, 3, f.env, false)
    expect(await f.readCalls()).toEqual([1])

    await writeFile(commitHookStatePath(f.dataRoot, fingerprint), JSON.stringify({
      schemaVersion: 1, hookFingerprint: fingerprint, ackedThrough: 1, processedThrough: 1, queueVersion: 2
    }))
    await expect(drainCommitNotifications(f.dataRoot, f.env)).resolves.toMatchObject({ delivered: 2, pending: 0 })
    expect(await f.readCalls()).toEqual([1, 2, 3])
    await expect(commitNotificationStatus(f.dataRoot, f.env)).resolves.toMatchObject({ ackedThrough: 3 })
  }, 30_000)

  it('treats a deleted checkpoint as absent, so the stopped backlog is not backfilled', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.env, true)
    const fingerprint = f.env.SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT!
    await writeFile(commitHookStatePath(f.dataRoot, fingerprint), '{')
    await commitTurn(f, 2, f.env, false)
    expect(await f.readCalls()).toEqual([1])

    await rm(commitHookStatePath(f.dataRoot, fingerprint))
    await expect(drainCommitNotifications(f.dataRoot, f.env))
      .resolves.toMatchObject({ delivered: 0, pending: 2 })
    await commitTurn(f, 3, f.env, true)
    expect(await f.readCalls()).toEqual([1, 3])
    await expect(commitNotificationStatus(f.dataRoot, f.env)).resolves.toMatchObject({ ackedThrough: 3 })
  }, 30_000)

  it('continues a changed fingerprint at the previous confirmed position', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.env, true)
    await commitTurn(f, 2, f.env, true)
    expect(await f.readCalls()).toEqual([1, 2])

    await commitTurn(f, 3, f.at('policy-v2'), true)
    expect(await f.readCalls()).toEqual([1, 2, 3])
    expect(await commitNotificationStatus(f.dataRoot, f.at('policy-v2'))).toMatchObject({ ackedThrough: 3 })
    expect(await commitNotificationStatus(f.dataRoot, f.env)).toMatchObject({ ackedThrough: 2 })
  }, 20_000)

  it('delivers the untouched backlog when the fingerprint changes', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.env, true)
    await commitTurn(f, 2, f.env, false)
    await commitTurn(f, 3, f.env, false)
    expect(await f.readCalls()).toEqual([1])

    await commitTurn(f, 4, f.at('policy-v2'), true)
    expect(await f.readCalls()).toEqual([1, 2, 3, 4])
    expect(await commitNotificationStatus(f.dataRoot, f.at('policy-v2'))).toMatchObject({ ackedThrough: 4 })
  }, 20_000)

  it('carries the old backlog into a changed fingerprint and keeps a scheduled retry waiting', async () => {
    const f = await fixture()
    await writeFile(f.blocked, '[2]')
    await commitTurn(f, 1, f.env, true)
    await commitTurn(f, 2, f.env, true)
    await commitTurn(f, 3, f.env, true)
    expect(await f.readCalls()).toEqual([1, 2, 3])
    expect(await commitNotificationStatus(f.dataRoot, f.env)).toMatchObject({ ackedThrough: 1, retryCount: 1 })

    await writeFile(f.blocked, '[]')
    await commitTurn(f, 4, f.at('policy-v2'), true)
    expect(await f.readCalls()).toEqual([1, 2, 3, 4])
    expect(await commitNotificationStatus(f.dataRoot, f.at('policy-v2'))).toMatchObject({ ackedThrough: 1, retryCount: 1 })

    const state = JSON.parse(await readFile(commitHookStatePath(f.dataRoot, 'policy-v2'), 'utf8'))
    const outcome = JSON.parse(await readFile(join(f.dataRoot, 'notifications/delivery-outcomes',
      stableHash('policy-v2'), '00000000000000000002.json'), 'utf8'))
    expect(state.hookFingerprint).toBe('policy-v2')
    expect(outcome).toMatchObject({ status: 'retry', failure: { sequence: 2, attempts: 1 } })
  }, 20_000)

  it('does not revive a dead letter when the fingerprint changes', async () => {
    const f = await fixture()
    await writeFile(f.blocked, '[1]')
    await commitTurn(f, 1, f.env, true)
    const records = await listRecords(f.dataRoot)
    const failure = { sequence: 1, recordId: records[0].recordId, attempts: COMMIT_NOTIFICATION_MAX_FAILURES,
      lastFailureAt: new Date().toISOString(), reason: 'exit' as const, exitCode: 1 }
    await saveOutcome(f.dataRoot, 'policy-v1', { sequence: 1, recordId: records[0].recordId, status: 'dead', failure })
    await publishDeadLetter(f.dataRoot, 'policy-v1', failure)
    expect(await f.readCalls()).toEqual([1])

    await writeFile(f.blocked, '[]')
    await commitTurn(f, 2, f.at('policy-v2'), true)
    expect(await f.readCalls()).toEqual([1, 2])
    expect(await commitNotificationStatus(f.dataRoot, f.at('policy-v2'))).toMatchObject({ deadLetterCount: 1 })
  }, 20_000)

  it('inherits the fingerprint with the most recent delivery activity, not the highest or the lowest', async () => {
    const f = await fixture()
    for (const [turn, fingerprint] of [[1, 'policy-low'], [2, 'policy-mid'], [3, 'policy-high']] as const) {
      await commitTurn(f, turn, f.at(fingerprint), true)
    }
    expect(await f.readCalls()).toEqual([1, 2, 3])

    const later = new Date(Date.now() + 60_000)
    await utimes(commitHookStatePath(f.dataRoot, 'policy-mid'), later, later)
    await commitTurn(f, 4, f.at('policy-next'), true)
    expect(await f.readCalls()).toEqual([1, 2, 3, 3, 4])
    expect(await commitNotificationStatus(f.dataRoot, f.at('policy-next'))).toMatchObject({ ackedThrough: 4 })
  }, 20_000)

  it('starts at the first record committed after the hook appears and leaves the history alone', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.noHook, true)
    await commitTurn(f, 2, f.noHook, true)
    expect(await f.readCalls()).toEqual([])

    await pump(f, f.env)
    expect(await f.readCalls()).toEqual([])
    expect(await commitNotificationStatus(f.dataRoot, f.env)).toMatchObject({ ackedThrough: null })

    await commitTurn(f, 3, f.env, true)
    expect(await f.readCalls()).toEqual([3])
    await pump(f, f.env)
    expect(await f.readCalls()).toEqual([3])
    expect(await commitNotificationStatus(f.dataRoot, f.env)).toMatchObject({ ackedThrough: 3, notifyBacklog: 0 })
  }, 20_000)

  it('sends nothing without a checkpoint from the daemon startup and from recovery', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.noHook, true)
    await commitTurn(f, 2, f.noHook, true)
    await drainRecorderDelivery(f.root, f.env)
    await recoverRecorder(f.root, f.env)

    expect(await f.readCalls()).toEqual([])
    expect(await commitNotificationStatus(f.dataRoot, f.env)).toMatchObject({ ackedThrough: null })
  }, 20_000)

  it('keeps a dead letter dead across a fingerprint change and still replays it on request', async () => {
    const f = await fixture()
    await writeFile(f.blocked, '[1]')
    await commitTurn(f, 1, f.env, true)
    const records = await listRecords(f.dataRoot)
    const failure = { sequence: 1, recordId: records[0].recordId, attempts: COMMIT_NOTIFICATION_MAX_FAILURES,
      lastFailureAt: new Date().toISOString(), reason: 'exit' as const, exitCode: 1 }
    await saveOutcome(f.dataRoot, 'policy-v1', { sequence: 1, recordId: records[0].recordId, status: 'dead', failure })
    await publishDeadLetter(f.dataRoot, 'policy-v1', failure)

    await writeFile(f.blocked, '[]')
    await commitTurn(f, 2, f.at('policy-v2'), true)
    expect(await f.readCalls()).toEqual([1, 2])
    await expect(await commitNotificationStatus(f.dataRoot, f.at('policy-v2'))).toMatchObject({ ackedThrough: 0, deadLetterCount: 1 })

    await expect(retryCommitNotifications(f.dataRoot, f.at('policy-v2'), 1)).resolves.toMatchObject({ requeued: 1, delivered: 1 })
    expect(await f.readCalls()).toEqual([1, 2, 1])
    await expect(await commitNotificationStatus(f.dataRoot, f.at('policy-v2'))).toMatchObject({ ackedThrough: 2 })
  }, 20_000)

  it('leaves an acknowledged record alone', async () => {
    const f = await fixture()
    await commitTurn(f, 1, f.env, true)
    expect(await f.readCalls()).toEqual([1])

    await expect(redeliverLatestCommitNotification(f.dataRoot, f.env)).resolves.toMatchObject({
      delivered: false, sequence: 1, reason: 'already acknowledged; no redelivery'
    })
    expect(await f.readCalls()).toEqual([1])
  }, 20_000)

  it('retries an unacknowledged record once and then treats it as acknowledged', async () => {
    const f = await fixture()
    await writeFile(f.blocked, '[1]')
    await commitTurn(f, 1, f.env, true)
    expect(await f.readCalls()).toEqual([1])

    await expect(redeliverLatestCommitNotification(f.dataRoot, f.env)).resolves.toMatchObject({
      delivered: false, sequence: 1, reason: 'scheduled retry; use normal notification drain'
    })
    expect(await f.readCalls()).toEqual([1])
    expect(await commitNotificationStatus(f.dataRoot, f.env)).toMatchObject({ failure: { sequence: 1, attempts: 1 } })
  }, 20_000)

  it('does not record a rejected callback as acknowledged', async () => {
    const f = await fixture()
    await writeFile(f.blocked, '[1]')
    await commitTurn(f, 1, f.env, true)

    const status = await commitNotificationStatus(f.dataRoot, f.env)
    expect(status).toMatchObject({ ackedThrough: 0, failure: { sequence: 1, attempts: 1 } })
    expect(await f.readCalls()).toEqual([1])
  }, 20_000)

  it('leaves dead letters to the normal drain and keeps the redelivery path off scheduled retries', async () => {
    const f = await fixture()
    await writeFile(f.blocked, '[1]')
    await commitTurn(f, 1, f.env, true)
    const records = await listRecords(f.dataRoot)
    const failure = { sequence: 1, recordId: records[0].recordId, attempts: COMMIT_NOTIFICATION_MAX_FAILURES,
      lastFailureAt: new Date().toISOString(), reason: 'exit' as const, exitCode: 1 }
    await saveOutcome(f.dataRoot, 'policy-v1', { sequence: 1, recordId: records[0].recordId, status: 'dead', failure })
    await publishDeadLetter(f.dataRoot, 'policy-v1', failure)

    await expect(redeliverLatestCommitNotification(f.dataRoot, f.env)).resolves.toMatchObject({
      delivered: false, sequence: 1, reason: 'recorder dead letter; automatic redelivery disabled'
    })
    expect(await f.readCalls()).toEqual([1])
  }, 20_000)
})