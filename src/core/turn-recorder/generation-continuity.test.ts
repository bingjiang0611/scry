import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { handleRecorderHook } from './recorder'
import { generationContinuity } from './generation-continuity'
import { recorderQuarantineIndexPath, recorderSessionRoot, recorderTurnRoot } from './runtime-state'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function committedSession(): Promise<{ root: string; dataRoot: string }> {
  const root = await mkdtemp(join(tmpdir(), 'scry-generation-gaps-'))
  roots.push(root)
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({ schemaVersion: 1, workspaceId: 'test', capture: { diff: false } }))
  await mkdir(join(root, '.scry', 'records'), { recursive: true })
  for (const [index, minute] of [0, 2].entries()) {
    await handleRecorderHook({
      provider: 'claude',
      event: 'UserPromptSubmit',
      workspace: root,
      payload: { session_id: 'gapped', prompt: `turn ${index}`, timestamp: `2026-11-15T16:0${minute}:00.000Z` }
    })
    expect(await handleRecorderHook({
      provider: 'claude',
      event: 'Stop',
      workspace: root,
      payload: { session_id: 'gapped', timestamp: `2026-11-15T16:0${minute}:05.000Z` }
    })).toMatchObject({ status: 'committed' })
  }
  return { root, dataRoot: join(root, '.scry') }
}

describe('generation continuity', () => {
  it('reports nothing for a session whose committed generations have no holes', async () => {
    const { dataRoot } = await committedSession()
    expect(await generationContinuity(dataRoot)).toEqual({ sessions: 0, generations: 0, reported: [] })
  })

  it('names each missing generation with the cause that is locally evident', async () => {
    const { dataRoot } = await committedSession()
    const names = (await readdir(join(dataRoot, 'records'))).sort()
    const second = join(dataRoot, 'records', names[1]!)
    await writeFile(second, JSON.stringify({ ...JSON.parse(await readFile(second, 'utf8')), generation: 5 }))
    await rm(join(dataRoot, 'records-summary.json'), { force: true })

    const sessionDir = recorderSessionRoot(dataRoot, 'claude', 'gapped')
    await mkdir(join(sessionDir, 'quarantine-index'), { recursive: true })
    await writeFile(recorderQuarantineIndexPath(sessionDir), JSON.stringify(['00000002']))
    await mkdir(recorderTurnRoot(sessionDir, 3), { recursive: true })

    const continuity = await generationContinuity(dataRoot)
    expect(continuity).toMatchObject({ sessions: 1, generations: 3 })
    expect(continuity.reported).toHaveLength(1)
    expect(continuity.reported[0]).toMatchObject({
      provider: 'claude',
      sessionId: 'gapped',
      committed: 2,
      maxGeneration: 5,
      more: 0
    })
    expect(continuity.reported[0]!.gaps).toEqual([
      { generation: 2, evidence: 'quarantined' },
      { generation: 3, evidence: 'turn_state_present' },
      { generation: 4, evidence: 'no_local_trace' }
    ])
  })

  it('counts every missing generation but lists a bounded number of them', async () => {
    const { dataRoot } = await committedSession()
    const names = (await readdir(join(dataRoot, 'records'))).sort()
    const second = join(dataRoot, 'records', names[1]!)
    await writeFile(second, JSON.stringify({ ...JSON.parse(await readFile(second, 'utf8')), generation: 20 }))
    await rm(join(dataRoot, 'records-summary.json'), { force: true })

    const continuity = await generationContinuity(dataRoot)
    expect(continuity).toMatchObject({ sessions: 1, generations: 18 })
    expect(continuity.reported[0]!.gaps).toHaveLength(10)
    expect(continuity.reported[0]!.more).toBe(8)
  })
})