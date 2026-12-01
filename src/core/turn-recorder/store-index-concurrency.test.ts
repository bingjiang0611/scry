import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { recordFiles, recordStoreIndexStats, resetRecordStoreIndex } from './store-index'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function dataRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'scry-index-races-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'records'), { recursive: true })
  return root
}

function recordName(sequence: number, recordId: number): string {
  return `${String(sequence).padStart(20, '0')}-${recordId.toString(16).padStart(32, '0')}.json`
}

/** Commits records the way the recorder does: write a temp file, then rename it into `records/`. */
async function committingWriter(dir: string, stop: { value: boolean }, pauseMs: number): Promise<number> {
  let sequence = 0
  while (!stop.value) {
    const name = recordName(++sequence, sequence)
    await writeFile(join(dir, `.${name}.tmp`), '{}')
    await rename(join(dir, `.${name}.tmp`), join(dir, name))
    if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs))
  }
  return sequence
}

async function failureRate(root: string, scans: number, pauseMs: number) {
  const dir = join(root, 'records')
  const stop = { value: false }
  const writer = committingWriter(dir, stop, pauseMs)
  let failures = 0
  let slowest = 0
  const startedAt = Date.now()
  for (let index = 0; index < scans; index++) {
    const scanStartedAt = Date.now()
    try {
      await recordFiles(root, { bypassIndex: true })
    } catch {
      failures++
    }
    slowest = Math.max(slowest, Date.now() - scanStartedAt)
  }
  stop.value = true
  await writer
  return { failures, scans, elapsedMs: Date.now() - startedAt, slowest }
}

describe('record index scans while records are being committed', () => {
  it('keeps serving a bursty commit stream without failing the reader', async () => {
    const root = await dataRoot()
    resetRecordStoreIndex()
    const measured = await failureRate(root, 200, 1)
    console.log(`index scans during 1ms-spaced commits: ${JSON.stringify(measured)}`)
    expect(measured.failures).toBe(0)
    console.log(`unstable snapshot fallbacks with 1ms-spaced commits: ${recordStoreIndexStats().unstable}`)
  }, 30_000)

  it('keeps serving commits with no gap at all instead of failing the reader', async () => {
    const root = await dataRoot()
    resetRecordStoreIndex()
    const measured = await failureRate(root, 30, 0)
    console.log(`index scans during back-to-back commits: ${JSON.stringify(measured)}`)
    expect(measured.failures).toBe(0)
    expect(recordStoreIndexStats().unstable).toBeGreaterThan(0)
  }, 30_000)
})