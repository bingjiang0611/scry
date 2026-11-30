import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleRecorderHook } from './recorder.js'
import { commitNotificationStatus, drainCommitNotifications, listRecords, readHealth } from './store.js'
import { commitHookStatePath } from './commit-delivery-state.js'
import { collectSupportBundle } from '../../cli/support-bundle.js'
import { runScryCli } from '../../cli/scry.js'

const roots: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

interface Fixture {
  root: string
  dataRoot: string
  fingerprint: string
  env: NodeJS.ProcessEnv
  cli: (argv: string[]) => Promise<{ code: number; stdout: string }>
  log: () => Promise<string>
  readCalls: () => Promise<number[]>
}

async function fixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), 'scry-checkpoint-state-'))
  roots.push(root)
  const dataRoot = join(root, '.scry')
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1, enabled: true, workspaceId: 'checkpoint-state',
    capture: { prompt: true, assistant: true, diff: false, toolOutput: 'summary', hooks: true }
  }))
  const calls = join(root, 'calls.jsonl')
  const hook = join(root, 'receiver.cjs')
  await writeFile(hook, `#!${process.execPath}
const fs = require('node:fs')
const n = JSON.parse(fs.readFileSync(0, 'utf8'))
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(n.sequence) + '\\n')
`)
  await chmod(hook, 0o700)
  const env = {
    HOME: root, XDG_STATE_HOME: join(root, 'state'), SCRY_GRANT_DIR: join(root, 'grants'),
    SCRY_RECORDER_COMMIT_HOOK: hook, SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT: 'policy-v1'
  }
  return {
    root, dataRoot, env, fingerprint: 'policy-v1',
    cli: async argv => {
      const written: string[] = []
      const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
        written.push(String(chunk))
        return true
      })
      const saved = new Map(Object.keys(env).map(key => [key, process.env[key]]))
      Object.assign(process.env, env)
      try {
        return { code: await runScryCli(argv), stdout: written.join('') }
      } finally {
        stdout.mockRestore()
        for (const [key, value] of saved) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    },
    log: async () => await readFile(join(dataRoot, 'logs', 'recorder.log'), 'utf8').catch(() => ''),
    readCalls: async () => {
      const text = await readFile(calls, 'utf8').catch(() => '')
      return text.trim() === '' ? [] : text.trim().split('\n').map(Number)
    }
  }
}

async function commitTurn(f: Fixture, turn: number): Promise<void> {
  for (const event of ['UserPromptSubmit', 'Stop']) {
    await handleRecorderHook({
      workspace: f.root, provider: 'pi', event, env: f.env, deferDelivery: true,
      payload: { session_id: 'session', turn_id: `turn-${turn}`, prompt: 'fixture', assistant_response: 'done' }
    })
  }
}

const checkpoint = (f: Fixture): string => commitHookStatePath(f.dataRoot, f.fingerprint)
const unreadableLogs = async (f: Fixture): Promise<number> =>
  ((await f.log()).match(/delivery checkpoint is unreadable/g) ?? []).length
const deletionWords = /\bdelete\b|\bremove\b|删除/i

async function breakCheckpoint(f: Fixture): Promise<void> {
  await writeFile(checkpoint(f), '{')
}

async function repairCheckpoint(f: Fixture, ackedThrough: number): Promise<void> {
  await writeFile(checkpoint(f), JSON.stringify({
    schemaVersion: 1, hookFingerprint: f.fingerprint, ackedThrough, processedThrough: ackedThrough, queueVersion: 2
  }))
}

describe('delivery checkpoint state changes', () => {
  it('logs one line per state change across corruption, repair and a second corruption', async () => {
    const f = await fixture()
    await commitTurn(f, 1)
    await drainCommitNotifications(f.dataRoot, f.env)
    expect(await f.readCalls()).toEqual([1])
    expect((await readHealth(f.dataRoot)).deliveryCheckpointUnreadableSince).toBeUndefined()
    expect(await unreadableLogs(f)).toBe(0)

    await breakCheckpoint(f)
    await commitTurn(f, 2)
    await commitTurn(f, 3)
    await commitTurn(f, 4)
    const broken = await readHealth(f.dataRoot)
    expect(broken.deliveryCheckpointUnreadableSince).toEqual(expect.any(String))
    expect(broken.deliveryCheckpointFailures).toBe(3)
    expect(await unreadableLogs(f)).toBe(1)
    expect(await f.readCalls()).toEqual([1])

    const since = broken.deliveryCheckpointUnreadableSince!
    await repairCheckpoint(f, 1)
    await commitTurn(f, 5)
    const repaired = await readHealth(f.dataRoot)
    expect(repaired.deliveryCheckpointUnreadableSince).toBeUndefined()
    expect(repaired.deliveryCheckpointFailures).toBe(3)
    const recoveries = (await f.log()).match(/delivery checkpoint is readable again after being unreadable since/g) ?? []
    expect(recoveries).toHaveLength(1)
    expect(await f.log()).toContain(`unreadable since ${since}`)

    await drainCommitNotifications(f.dataRoot, f.env)
    expect(await f.readCalls()).toEqual([1, 2, 3, 4, 5])
    await expect(commitNotificationStatus(f.dataRoot, f.env)).resolves.toMatchObject({ ackedThrough: 5, notifyBacklog: 0 })

    await breakCheckpoint(f)
    await commitTurn(f, 6)
    expect((await readHealth(f.dataRoot)).deliveryCheckpointUnreadableSince).toEqual(expect.any(String))
    expect(await unreadableLogs(f)).toBe(2)
  }, 40_000)

  it('keeps the unreadable-since marker through successful commits that clear lastError', async () => {
    const f = await fixture()
    await commitTurn(f, 1)
    await breakCheckpoint(f)
    await commitTurn(f, 2)
    await commitTurn(f, 3)

    const health = await readHealth(f.dataRoot)
    expect(health.lastError).toBeUndefined()
    expect(health.deliveryCheckpointUnreadableSince).toEqual(expect.any(String))
    expect((await listRecords(f.dataRoot)).map(record => record.sequence)).toEqual([1, 2, 3])
    expect(await f.log()).toMatch(/ERROR delivery checkpoint is unreadable/)
    expect(await unreadableLogs(f)).toBe(1)

    await repairCheckpoint(f, 1)
    await commitTurn(f, 4)
    const repaired = await readHealth(f.dataRoot)
    expect(repaired.deliveryCheckpointUnreadableSince).toBeUndefined()
    expect(repaired.lastError).toBeUndefined()
  }, 40_000)
})

describe('delivery checkpoint guidance', () => {
  it('offers repair, not deletion, in notify-drain and the support bundle', async () => {
    const f = await fixture()
    await commitTurn(f, 1)
    await breakCheckpoint(f)
    await commitTurn(f, 2)

    const drain = await drainCommitNotifications(f.dataRoot, f.env)
    expect(drain).toMatchObject({ delivered: 0, pending: null, checkpointUnreadable: true })
    expect(drain.remediation).toMatch(/repair the checkpoint file with valid JSON/)
    expect(drain.remediation).not.toMatch(deletionWords)

    const printed = await f.cli(['recorder', 'notify-drain', '--workspace', f.root])
    expect(printed.code).toBe(3)
    const output = JSON.parse(printed.stdout) as { remediation: string; checkpointUnreadable: boolean }
    expect(output.checkpointUnreadable).toBe(true)
    expect(output.remediation).toMatch(/repair the checkpoint file with valid JSON/)
    expect(output.remediation).not.toMatch(deletionWords)

    const bundle = await collectSupportBundle(f.root, f.env)
    if (!bundle.recorder.enabled) throw new Error('fixture not enabled')
    expect(bundle.recorder.health.deliveryCheckpointUnreadableSince).toEqual(expect.any(String))
    expect(bundle.recorder.health.deliveryCheckpointFailures).toBe(1)
  }, 40_000)

  it('reports the unreadable checkpoint and its start time in doctor without a deletion instruction', async () => {
    const f = await fixture()
    await commitTurn(f, 1)
    await breakCheckpoint(f)
    await commitTurn(f, 2)
    const since = (await readHealth(f.dataRoot)).deliveryCheckpointUnreadableSince

    const doctor = await f.cli(['doctor', '--workspace', f.root])
    expect(doctor.code).toBe(5)
    const report = JSON.parse(doctor.stdout) as { checks: Array<{ id: string; status: string; detail: string; remediation?: string }> }
    const check = report.checks.find(item => item.id === 'commitHook.delivery')
    expect(check).toMatchObject({ status: 'fail' })
    expect(check!.detail).toMatch(/delivery checkpoint is unreadable/)
    expect(check!.detail).toContain(since!)
    expect(`${check!.detail} ${check!.remediation}`).toMatch(/repair the checkpoint file with valid JSON/)
    expect(`${check!.detail} ${check!.remediation}`).not.toMatch(deletionWords)
  }, 40_000)
})