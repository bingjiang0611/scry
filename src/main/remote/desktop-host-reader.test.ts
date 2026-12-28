import { unlinkSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DESKTOP_HISTORY_CHUNK_BYTES, DESKTOP_HISTORY_MAX_BYTES } from '../../shared/desktop-remote'
import { parseDesktopHostRead } from './desktop-host-reader'
import { desktopReaderFixture, removeFixtureRoots } from './desktop-host-reader.fixtures'
import { prepareRunAttachments, storeAttachmentReference } from '../attachment-store'
import { upsertTraceArchiveTurn } from '../transcript-archive'
import type { ActiveRun } from '../../shared/trace'

const roots: string[] = []
afterEach(() => { vi.restoreAllMocks(); removeFixtureRoots(roots) })
function fixture() {
  const created = desktopReaderFixture()
  roots.push(created.root)
  return created
}

describe('desktop authenticated evidence source', () => {
  it('keeps Rotom history distinct from a legacy Pi profile and rejects unregistered identities', () => {
    const history = (providerId: string, agentProfileId: string) => parseDesktopHostRead({
      kind: 'history', context: { cwd: '/repo', externalSessionId: 'same', providerId, agentProfileId }
    })
    expect(history('rotom', 'rotom:default')).toMatchObject({ context: { providerId: 'rotom', agentProfileId: 'rotom:default' } })
    expect(history('pi', 'pi:rotom')).toMatchObject({ context: { providerId: 'pi', agentProfileId: 'pi:rotom' } })
    expect(() => history('pi_rpc', 'rotom:default')).toThrow('provider_unsupported')
  })

  it('preserves unknown fork-prefix turns and their exact archived images under catalog-bound session display', async () => {
    const f = fixture()
    f.archive(0)
    const bytes = Buffer.from('iVBORw0KGgo=', 'base64')
    const runId = 'fork-legacy'
    const [image] = prepareRunAttachments(f.userDataDir, runId, [{ kind: 'image', name: 'legacy.png', mimeType: 'image/png', dataBase64: bytes.toString('base64') }])
    expect(upsertTraceArchiveTurn({ userDataDir: f.userDataDir, cwd: f.context.cwd, providerId: 'codex', sessionId: f.context.externalSessionId,
      turn: { runId, userText: 'unknown fork prefix', ts: Date.now(), items: [], done: true,
        attachments: [storeAttachmentReference(f.userDataDir, runId, image)] } })).toBe(true)
    await expect(f.read({ kind: 'history', context: f.context })).rejects.toThrow('history_profile_unavailable')
    const query = parseDesktopHostRead({ kind: 'history', historyScope: 'session', context: f.context, images: true })
    const page = await f.read(query)
    if (page.kind !== 'history') throw new Error('wrong response')
    expect(page.history.historyScope).toBe('session')
    expect(page.history.turns.map(turn => turn.userText)).toEqual(expect.arrayContaining(['prompt 0', 'unknown fork prefix']))
    expect(page.history.imageCounts).toEqual({ [runId]: 1 })
    await expect(f.read({ kind: 'image', historyScope: 'session', context: f.context, runId, index: 0 }))
      .resolves.toMatchObject({ kind: 'image_chunk', historyScope: 'session', data: bytes.toString('base64') })
    await expect(f.read({ kind: 'history', historyScope: 'session', context: { ...f.context, externalSessionId: 'invented' } }))
      .rejects.toThrow('history_session_not_found')
    expect(() => parseDesktopHostRead({ kind: 'trace', historyScope: 'session', context: f.context, runId })).toThrow('invalid_request')
  })
  it.each([undefined, 'native-image-turn'])('reads archived image bytes after restart with native turn ID %s and refuses a symlink replacement', async (providerTurnId) => {
    const f = fixture()
    const bytes = Buffer.from('iVBORw0KGgo=', 'base64')
    const runId = 'run-image-2'
    const [image] = prepareRunAttachments(f.userDataDir, runId, [{ kind: 'image', name: 'image.png', mimeType: 'image/png', dataBase64: bytes.toString('base64') }])
    expect(upsertTraceArchiveTurn({ userDataDir: f.userDataDir, cwd: f.context.cwd, providerId: 'codex', sessionId: f.context.externalSessionId,
      turn: { runId, providerTurnId, agentProfileId: null, userText: '', done: true, items: [], attachments: [storeAttachmentReference(f.userDataDir, runId, image)] } })).toBe(true)
    const history = await f.read({ kind: 'history', context: f.context, images: true })
    expect(history).toMatchObject({ history: { imageCounts: { [runId]: 1 } } })
    if (history.kind !== 'history') throw new Error('wrong response')
    const query = parseDesktopHostRead({ kind: 'image', context: f.context, runId, providerTurnId: history.history.turns[0].providerTurnId, index: 0 })
    if (query.kind !== 'image') throw new Error('wrong query')
    await expect(f.read(query)).resolves.toMatchObject({ kind: 'image_chunk', data: bytes.toString('base64'), name: image.name })
    await expect(f.read({ ...query, context: { ...f.context, agentProfileId: 'different' } })).rejects.toThrow('history_profile_unavailable')
    if (providerTurnId) {
      await expect(f.read(parseDesktopHostRead({ ...query, runId: 'different-run' }))).rejects.toThrow('唯一匹配')
      await expect(f.read(parseDesktopHostRead({ ...query, providerTurnId: 'different-turn' }))).rejects.toThrow('归档不存在')
    }
    const outside = join(f.root, 'not-an-owned-image.png')
    writeFileSync(outside, bytes)
    unlinkSync(image.path!)
    symlinkSync(outside, image.path!)
    await expect(f.read(query)).rejects.toThrow()
  })

  it('advertises managed worktrees only with host-owned readers and reauthorizes every repository request', async () => {
    const workspaceChoices = vi.fn(async (request) => ({ status: 'unavailable' as const, reason: request.cwd }))
    const validateWorkspaceBranch = vi.fn(async (request) => ({ status: 'available' as const, data: { name: request.name } }))
    const f = desktopReaderFixture({ workspaceChoices, validateWorkspaceBranch })
    roots.push(f.root)
    await expect(f.read({ kind: 'info' })).resolves.toMatchObject({ managedWorktrees: 1 })
    const choices = parseDesktopHostRead({ kind: 'workspaceChoices', request: { cwd: f.context.cwd, kind: 'branches', query: '' } })
    await expect(f.read(choices)).resolves.toEqual({ kind: 'workspaceChoices', value: { status: 'unavailable', reason: f.context.cwd } })
    const repositoryId = 'a'.repeat(64)
    const branch = parseDesktopHostRead({ kind: 'validateWorkspaceBranch', request: { cwd: f.context.cwd, repositoryId, name: 'topic' } })
    await expect(f.read(branch)).resolves.toEqual({ kind: 'validateWorkspaceBranch', value: { status: 'available', data: { name: 'topic' } } })
    f.revoke()
    await expect(f.read(choices)).rejects.toThrow('workspace_not_authorized')
    expect(workspaceChoices).toHaveBeenCalledTimes(1)
    expect(() => parseDesktopHostRead({ kind: 'workspaceChoices', request: { cwd: f.context.cwd, kind: 'branches', selectedWorktreeId: '../escape' } })).toThrow('invalid_request')
  })

  it('serves trace deltas only on request and keeps the legacy snapshot shape for older clients', async () => {
    const f = fixture()
    expect(await f.read({ kind: 'info' })).toMatchObject({ kind: 'info', traceDelta: 1 })
    const runId = 'run-delta-1'
    const item = (index: number) => ({ id: `event-${index}`, runId, ts: '2026-10-23T00:00:00Z', kind: 'model' as const, stage: 'text', text: `t${index}` })
    const run: ActiveRun = { runId, cwd: f.context.cwd, providerId: 'codex', externalSessionId: f.context.externalSessionId, userText: 'task', items: [item(0), item(1)], done: false }
    f.setRun(run)
    // An older client never sends `delta`: exactly the previous response, no revision.
    const legacy = await f.read({ kind: 'trace', context: f.context, runId, images: true })
    expect(Object.keys(legacy).sort()).toEqual(['imageCount', 'kind', 'run'])
    const reset = await f.read(parseDesktopHostRead({ kind: 'trace', context: f.context, runId, images: true, delta: {} }))
    if (reset.kind !== 'trace' || !reset.revision) throw new Error('expected a reset snapshot')
    expect(reset).toMatchObject({ reset: true, imageCount: 0, run: { items: [item(0), item(1)] } })
    run.items[1] = { ...item(1), text: 'edited in place' }
    run.items.push(item(2))
    run.done = true
    const delta = await f.read(parseDesktopHostRead({ kind: 'trace', context: f.context, runId, images: true, delta: { after: { revision: reset.revision, count: 2 } } }))
    expect(delta).toMatchObject({ kind: 'trace_delta', base: reset.revision, count: 3, imageCount: 0, run: { runId, done: true },
      changes: [{ index: 1, item: { text: 'edited in place' } }, { index: 2, item: item(2) }] })
    expect(delta.kind === 'trace_delta' && 'items' in delta.run).toBe(false)
    expect(await f.read({ kind: 'trace', context: f.context, runId, delta: { after: { revision: reset.revision, count: 5 } } })).toMatchObject({ kind: 'trace', reset: true })
    // A delta request with mismatched context or revoked workspace access is rejected.
    await expect(f.read({ kind: 'trace', context: { ...f.context, providerId: 'claude' }, runId, delta: { after: { revision: reset.revision, count: 2 } } })).rejects.toThrow('run_context_mismatch')
    f.revoke()
    await expect(f.read({ kind: 'trace', context: f.context, runId, delta: {} })).rejects.toThrow('workspace_not_authorized')
    for (const delta of [null, { after: null }, { after: { revision: '', count: 0 } }, { after: { revision: 'r', count: -1 } }, { after: { revision: 'r', count: 1.5 } }]) {
      expect(() => parseDesktopHostRead({ kind: 'trace', context: f.context, runId, delta })).toThrow('invalid_request')
    }
  })

  it('keeps departed runs out of the live trace and live attachment read', async () => {
    const f = fixture()
    const runId = 'run-departed'
    // A device's read (no flag) keeps the contract: a settled run is released to the archive.
    expect(await f.read(parseDesktopHostRead({ kind: 'trace', context: f.context, runId }))).toEqual({ kind: 'trace', run: null })
    await expect(f.read(parseDesktopHostRead({ kind: 'image', context: f.context, runId, index: 0 }))).rejects.toThrow()
  })

  it('does not invent an empty available history and rejects workspace/profile mismatches', async () => {
    const f = fixture()
    expect(await f.read({ kind: 'history', context: f.context })).toMatchObject({ history: { status: 'unavailable', reason: 'trace_archive_unavailable' } })
    f.setRun({ runId: 'run-native', cwd: f.context.cwd, providerId: 'codex', agentProfileId: 'another-profile', userText: 'task', items: [], done: false })
    await expect(f.read({ kind: 'trace', context: f.context, runId: 'run-native' })).rejects.toThrow('run_context_mismatch')
    f.revoke()
    await expect(f.read({ kind: 'history', context: f.context })).rejects.toThrow('workspace_not_authorized')
  })

  it('caps assembled pages at 512 MiB instead of dropping evidence from an oversized turn', async () => {
    const f = fixture()
    expect(DESKTOP_HISTORY_MAX_BYTES).toBe(512 * 1024 * 1024)
    expect(f.archive(0)).toBe(true)
    const byteLength = Buffer.byteLength
    vi.spyOn(Buffer, 'byteLength').mockImplementation((value, encoding) =>
      typeof value === 'string' && value.startsWith('{"kind":"history"')
        ? DESKTOP_HISTORY_MAX_BYTES + 1
        : byteLength(value, encoding))
    await expect(f.read({ kind: 'history', context: f.context, byteChunks: true })).rejects.toThrow('desktop_evidence_response_too_large')
  })

  it('parses only bounded desktop read operations', () => {
    expect(parseDesktopHostRead({ kind: 'info' })).toEqual({ kind: 'info' })
    const context = { cwd: '/repo', providerId: 'pi', externalSessionId: 'session' }
    const chunked = { kind: 'history', context, byteChunks: true, chunk: { id: 'page', offset: DESKTOP_HISTORY_CHUNK_BYTES } }
    expect(parseDesktopHostRead(chunked)).toEqual(chunked)
    const traceChunk = { kind: 'trace', context, runId: 'run-live', images: true, byteChunks: true, chunk: { id: 'page', offset: DESKTOP_HISTORY_CHUNK_BYTES } }
    expect(parseDesktopHostRead(traceChunk)).toEqual(traceChunk)
    for (const query of [{ ...traceChunk, byteChunks: undefined }, { ...traceChunk, byteChunks: false }, { ...traceChunk, chunk: { id: 'page', offset: 0 } }]) {
      expect(() => parseDesktopHostRead(query)).toThrow('invalid_request')
    }
    const image = { kind: 'image', context, runId: 'run-image', providerTurnId: 'native-turn', index: 0 }
    expect(parseDesktopHostRead(image)).toEqual(image)
    const tail = { kind: 'trace', context, runId: 'run-live', settledTail: true }
    for (const query of [...[true, 'true', 1, null, false, {}].map(settledTail => ({ ...tail, settledTail })),
      { ...image, settledTail: true }, { ...chunked, settledTail: true }]) {
      expect(() => parseDesktopHostRead(query)).toThrow('invalid_request')
    }
    for (const providerTurnId of ['', 'x'.repeat(257), 'native\0turn', 1, null]) {
      expect(() => parseDesktopHostRead({ ...image, providerTurnId })).toThrow('invalid_request')
    }
    for (const query of [
      { ...chunked, byteChunks: false }, { ...chunked, byteChunks: undefined },
      ...[-1, 0, 1.5, DESKTOP_HISTORY_MAX_BYTES].map(offset => ({ ...chunked, chunk: { id: 'page', offset } })),
      { ...chunked, chunk: { id: '', offset: DESKTOP_HISTORY_CHUNK_BYTES } }
    ]) expect(() => parseDesktopHostRead(query)).toThrow('invalid_request')
    for (const query of [null, { kind: 'shell' }, { kind: 'trace', context: {} },
      { kind: 'history', context: { cwd: '/repo', providerId: 'codex' } },
      { kind: 'history', context: { cwd: '/repo', providerId: 'codex', externalSessionId: 'id' }, before: -1 }]) {
      expect(() => parseDesktopHostRead(query)).toThrow()
    }
  })
})
