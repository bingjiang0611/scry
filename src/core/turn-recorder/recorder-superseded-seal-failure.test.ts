import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleRecorderHook } from './recorder'
import { listRecords } from './store'
import { resolveRecorderEnablement } from './config'
import { sealExpiredQuarantinedTurns } from './managed-orphan'
import { recorderPendingHealth, recorderQuarantineIndexPath, recorderQuarantinedOpenTurns, recorderSessionRoot } from './runtime-state'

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

const recordsWrite = (path: string) => path.includes(`${sep}records${sep}`)

const roots: string[] = []

afterEach(async () => {
  faults.write = null
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

const jsonl = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n'

async function workspace() {
  const root = await mkdtemp(join(tmpdir(), 'scry-superseded-seal-'))
  roots.push(root)
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({ schemaVersion: 1, workspaceId: 'test', capture: { diff: false } }))
  await mkdir(join(root, '.scry', 'records'), { recursive: true })
  return { root, transcript: join(root, 'qoder-session.jsonl') }
}

function rows(sessionId: string, cwd: string, promptId: string, requestSetId: string, prompt: string, toolUseId: string) {
  return [
    { sessionId, cwd, type: 'user', uuid: `${promptId}-user`, promptId, requestSetId, message: { role: 'user', content: prompt } },
    {
      sessionId, cwd, type: 'assistant', uuid: `${promptId}-call`, parentUuid: `${promptId}-user`, promptId,
      message: { id: `${toolUseId}-message`, content: [{ type: 'tool_use', id: toolUseId, name: 'Read', input: { file_path: `${promptId}.txt` } }] }
    },
    {
      sessionId, cwd, type: 'user', uuid: `${promptId}-result`, parentUuid: `${promptId}-call`, promptId,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content: `${promptId} read` }] }
    },
    {
      sessionId, cwd, type: 'assistant', uuid: `${promptId}-answer`, parentUuid: `${promptId}-result`, promptId,
      message: { id: `${promptId}-answer-message`, stop_reason: 'end_turn', content: [{ type: 'text', text: `${promptId} answer` }], usage: { input_tokens: 3, output_tokens: 2 } }
    }
  ]
}

describe('a superseded turn whose seal also fails', () => {
  it('quarantines the old turn instead of letting the new turn overwrite it', async () => {
    const { root, transcript } = await workspace()
    const sessionId = 'qoder-superseded-seal-failure'
    const base = { session_id: sessionId, cwd: root, transcript_path: transcript }
    const dataRoot = join(root, '.scry')

    expect(await handleRecorderHook({ provider: 'qoder', workspace: root, event: 'UserPromptSubmit', payload: {
      ...base, request_set_id: 'R1', prompt: 'first prompt', timestamp: '2026-11-15T16:20:05.000Z'
    } })).toMatchObject({ status: 'started' })
    await writeFile(transcript, jsonl(rows(sessionId, root, 'P1', 'R1', 'first prompt', 'tool-1')))

    faults.write = recordsWrite
    const secondStart = await handleRecorderHook({ provider: 'qoder', workspace: root, event: 'UserPromptSubmit', payload: {
      ...base, request_set_id: 'R2', prompt: 'second prompt', timestamp: '2026-11-15T16:31:45.000Z'
    } })
    faults.write = null
    expect(secondStart).toMatchObject({ status: 'started' })

    const sessionDir = recorderSessionRoot(dataRoot, 'qoder', sessionId)
    expect(await listRecords(dataRoot)).toEqual([])
    const current = JSON.parse(await readFile(join(sessionDir, 'open.json'), 'utf8'))
    expect(current.generation).toBe(2)
    const quarantined = await recorderQuarantinedOpenTurns(sessionDir, { reconcile: true })
    expect(quarantined.map(item => ({ generation: item.generation, reason: (item as { reason?: string }).reason })))
      .toEqual([{ generation: 1, reason: 'superseded_seal_failed' }])
    const index = JSON.parse(await readFile(recorderQuarantineIndexPath(sessionDir), 'utf8'))
    expect(index).toEqual(['00000001'])

    const health = await recorderPendingHealth(dataRoot)
    expect(health.quarantinedTurns).toEqual({ superseded_seal_failed: 1 })
    expect(health.pendingCount).toBeGreaterThanOrEqual(1)
  })

  it('seals the quarantined turn on recovery and records the reason code', async () => {
    const { root, transcript } = await workspace()
    const sessionId = 'qoder-superseded-seal-recovery'
    const base = { session_id: sessionId, cwd: root, transcript_path: transcript }
    const dataRoot = join(root, '.scry')

    await handleRecorderHook({ provider: 'qoder', workspace: root, event: 'UserPromptSubmit', payload: {
      ...base, request_set_id: 'R1', prompt: 'first prompt', timestamp: '2026-11-15T16:20:05.000Z'
    } })
    await writeFile(transcript, jsonl(rows(sessionId, root, 'P1', 'R1', 'first prompt', 'tool-1')))
    faults.write = recordsWrite
    await handleRecorderHook({ provider: 'qoder', workspace: root, event: 'UserPromptSubmit', payload: {
      ...base, request_set_id: 'R2', prompt: 'second prompt', timestamp: '2026-11-15T16:31:45.000Z'
    } })
    faults.write = null

    await writeFile(transcript, jsonl(rows(sessionId, root, 'P2', 'R2', 'second prompt', 'tool-2')), { flag: 'a' })
    await handleRecorderHook({ provider: 'qoder', workspace: root, event: 'PreToolUse:Read', payload: {
      ...base, parent_request_set_id: 'R2', tool_name: 'Read', tool_use_id: 'tool-2', tool_input: { file_path: 'P2.txt' },
      timestamp: '2026-11-15T16:31:50.000Z'
    } })
    expect(await handleRecorderHook({ provider: 'qoder', workspace: root, event: 'Stop', payload: {
      ...base, parent_request_set_id: 'R2', assistant_response: 'P2 answer', timestamp: '2026-11-15T16:32:00.000Z'
    } })).toMatchObject({ status: 'committed' })

    const enablement = await resolveRecorderEnablement(root, process.env)
    if (!enablement.enabled) throw new Error('recorder enablement did not resolve')
    const sessionDir = recorderSessionRoot(dataRoot, 'qoder', sessionId)
    const sealed = await sealExpiredQuarantinedTurns(enablement, sessionDir, { thresholdMs: 0 })
    expect(sealed.sealed).toBe(1)

    const records = await listRecords(dataRoot)
    const recovered = records.find(record => record.generation === 1)
    const second = records.find(record => record.generation === 2)
    expect(recovered?.status).toBe('interrupted')
    expect(recovered?.diff.status).toBe('unavailable')
    expect(recovered?.diff.reasonCodes).toEqual(['superseded_seal_failed'])
    expect(second?.status).toBe('completed')
  })
})