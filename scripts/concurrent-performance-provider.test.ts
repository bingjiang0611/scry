import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { runConcurrentFixture } from './fixtures/concurrent-performance-provider'

it('streams the fixed workload into the adapter and writes no recorder state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'scry fixture "quoted" '))
  const cwd = join(root, 'workspace')
  await mkdir(cwd, { recursive: true })
  try {
    const events: Array<Record<string, unknown>> = []
    const run = runConcurrentFixture({
      runId: 'quoted-path-fixture', prompt: 'fixture', cwd, attachments: [],
      emit: event => events.push(event as Record<string, unknown>)
    }, 'claude')
    // Interrupting before the first cycle keeps the 20-second streaming loop out of the test.
    run.interrupt()
    const result = await run.promise
    expect(result).toMatchObject({ status: 'interrupted', externalSessionId: 'concurrent-quoted-path-fixture' })
    expect(events.filter(event => event.kind === 'harness')).toEqual([
      expect.objectContaining({ stage: 'result', text: 'concurrent fixture completed' })
    ])
    expect(events.map(event => event.text).filter(text => text === 'CONCURRENT_FIXTURE_COMPLETE')).toHaveLength(1)
    expect(await readdir(cwd)).toEqual([])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})