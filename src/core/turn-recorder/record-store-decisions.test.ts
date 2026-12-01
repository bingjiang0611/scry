import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, it } from 'vitest'
import { handleRecorderHook } from './recorder'
import { listRecords } from './store'
import { recordStoreIndexStats, scanRecords } from './store-index'
import { commitNotificationStatus, drainCommitNotifications } from './store-notifications'
import { configuredCommitHookFingerprint } from './commit-hook-process'
import { requeueLostOutcome } from './commit-delivery-ledger'

const roots: string[] = []
const stops: Array<{ value: boolean }> = []

afterEach(async () => {
  for (const stop of stops.splice(0)) stop.value = true
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function fixture(): Promise<{ dataRoot: string; env: NodeJS.ProcessEnv; capture: string }> {
  const root = await mkdtemp(join(tmpdir(), 'scry-store-decisions-'))
  roots.push(root)
  const capture = join(root, 'delivery.jsonl')
  const hook = join(root, 'capture.cjs')
  await writeFile(hook, `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(capture)}, 'delivered\\n')\n`, { mode: 0o700 })
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1, enabled: true, workspaceId: 'decisions', dataDir: '.scry', capture: { diff: false }
  }))
  const env = { HOME: root, PATH: process.env.PATH, SCRY_RECORDER_COMMIT_HOOK: hook }
  for (const [sessionId, minute] of [['decisions-a', '00'], ['decisions-b', '02']] as const) {
    for (const [event, suffix] of [['UserPromptSubmit', { prompt: 'x' }], ['Stop', { assistant_response: 'done' }]] as const) {
      await handleRecorderHook({
        workspace: root,
        provider: 'pi',
        event,
        env,
        deferDelivery: true,
        payload: { session_id: sessionId, timestamp: `2026-11-15T17:${minute}:0${event === 'Stop' ? 5 : 0}.000Z`, ...suffix }
      })
    }
  }
  const dataRoot = join(root, '.scry')
  await Promise.all(Array.from({ length: 400 }, (unused, index) =>
    writeFile(join(dataRoot, 'records', `.seeded-${index}`), '{}')))
  return { dataRoot, env, capture }
}

function churn(directory: string, stop: { value: boolean }, count = { value: 0 }): typeof count {
  void (async () => {
    for (let index = 0; !stop.value; index++) {
      try {
        const temporary = join(directory, `.churn-${index % 8}`)
        await mkdir(temporary)
        await rmdir(temporary)
        count.value++
      } catch {
        await sleep(1)
      }
    }
  })()
  return count
}

function committingWriter(dataRoot: string): { stop: { value: boolean }; count: { value: number } } {
  const stop = { value: false }
  stops.push(stop)
  return { stop, count: churn(join(dataRoot, 'records'), stop) }
}

async function deliveredLines(capture: string): Promise<number> {
  const source = await readFile(capture, 'utf8').catch(() => '')
  return source.split('\n').filter(Boolean).length
}

describe('record store scans under continuous commits', () => {
  it('keeps answering readers while the scan cannot settle', async () => {
    const { dataRoot } = await fixture()
    const { stop } = committingWriter(dataRoot)
    try {
      let unstable = 0
      for (let attempt = 0; attempt < 20; attempt++) {
        const scan = await scanRecords(dataRoot, { bypassIndex: true })
        if (!scan.stable) unstable++
        expect(scan.entries.length).toBeGreaterThanOrEqual(2)
        expect((await listRecords(dataRoot)).length).toBeGreaterThanOrEqual(2)
      }
      expect(unstable).toBeGreaterThan(0)
    } finally {
      stop.value = true
    }
  }, 30_000)

  it('defers a delivery pass instead of advancing from an unsettled list', async () => {
    const { dataRoot, env, capture } = await fixture()
    const { stop, count } = committingWriter(dataRoot)
    let busy = 0
    try {
      for (let attempt = 0; attempt < 10; attempt++) {
        const before = await commitNotificationStatus(dataRoot, env)
        const linesBefore = await deliveredLines(capture)
        const drain = await drainCommitNotifications(dataRoot, env)
        if (!drain.recordStoreBusy) continue
        busy++
        expect(drain).toMatchObject({ delivered: 0, truncated: false })
        expect(await deliveredLines(capture)).toBe(linesBefore)
        expect(await commitNotificationStatus(dataRoot, env)).toEqual(before)
      }
    } finally {
      stop.value = true
    }
    console.log(`churn iterations: ${count.value}; unstable: ${recordStoreIndexStats().unstable}`)
    expect(busy).toBeGreaterThan(0)

    await drainCommitNotifications(dataRoot, env)
    const settled = await commitNotificationStatus(dataRoot, env)
    expect(settled.ackedThrough).toBe(2)
    expect(settled.notifyBacklog).toBe(0)
    expect(await deliveredLines(capture)).toBe(2)
  }, 60_000)

  it('still delivers everything when an archiver was writing the store, with no new commit', async () => {
    const { dataRoot, env, capture } = await fixture()
    const unstableBefore = recordStoreIndexStats().unstable
    const stop = { value: false }
    churn(join(dataRoot, 'records'), stop)
    const gate = (async () => {
      while (!stop.value && recordStoreIndexStats().unstable < unstableBefore + 2) await sleep(1)
      stop.value = true
    })()
    const drain = await drainCommitNotifications(dataRoot, env)
    stop.value = true
    await gate

    expect(recordStoreIndexStats().unstable).toBeGreaterThanOrEqual(unstableBefore + 2)
    expect(drain).toMatchObject({ delivered: 2, truncated: false })
    expect(drain.recordStoreBusy).toBeUndefined()
    expect(await deliveredLines(capture)).toBe(2)
    const settled = await commitNotificationStatus(dataRoot, env)
    expect(settled.ackedThrough).toBe(2)
    expect(settled.notifyBacklog).toBe(0)
  }, 30_000)

  it('refuses to answer whether a sequence lost its record from an unsettled scan', async () => {
    const { dataRoot, env } = await fixture()
    const fingerprint = configuredCommitHookFingerprint(env)
    const { stop } = committingWriter(dataRoot)
    const outcomes = new Set<string>()
    try {
      for (let attempt = 0; attempt < 50; attempt++) {
        outcomes.add(String(await requeueLostOutcome(dataRoot, fingerprint, 1).then(
          (requeued) => `resolved:${requeued}`,
          (error: { code?: string }) => error.code ?? 'error'
        )))
        if (outcomes.has('record_store_index_unstable')) break
      }
    } finally {
      stop.value = true
    }
    expect(outcomes.has('record_store_index_unstable')).toBe(true)
  }, 30_000)
})