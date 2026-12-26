import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RemoteHostRuntime } from '../../host-runtime/host-runtime-types'
import { createRemoteHistoryHandlers } from './remote-history'
import { piNativeSessionDirectory } from '../pi-native-history'

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

const sessionId = '11111111-1111-4111-8111-111111111111'

function fixture(catalog: Array<{ providerId: string; agentProfileId?: string }>) {
  const root = mkdtempSync(join(tmpdir(), 'scry-remote-history-bootstrap-'))
  roots.push(root)
  const cwd = join(root, 'project')
  const homeDir = join(root, 'home')
  const userDataDir = join(root, 'data')
  mkdirSync(cwd, { recursive: true })
  mkdirSync(homeDir, { recursive: true })
  const sessions = catalog.map((entry) => ({
    providerId: entry.providerId,
    cwd,
    sessionId: sessionId,
    externalSessionId: sessionId,
    ...(entry.agentProfileId !== undefined ? { agentProfileId: entry.agentProfileId } : {})
  }))
  const runtime = {
    homeDir,
    appSessionStore: () => ({ load: () => sessions }),
    resolveRemoteProjectDirectory: (dir: string) => dir,
    runs: { activeStates: () => [] }
  } as unknown as RemoteHostRuntime
  const handlers = createRemoteHistoryHandlers(runtime, userDataDir)
  const sessionRoot = join(homeDir, '.pi', 'agent', 'sessions')
  function writeNative(fileName: string, question: string, answer: string) {
    const directory = piNativeSessionDirectory(sessionRoot, cwd)
    mkdirSync(directory, { recursive: true })
    const header = { type: 'session', version: 3, id: sessionId, cwd }
    const user = { type: 'message', id: 'u', parentId: null, timestamp: '2026-10-01T00:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: question }] } }
    const assistant = { type: 'message', id: 'a', parentId: 'u', timestamp: '2026-10-01T00:00:01.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text: answer }] } }
    writeFileSync(join(directory, fileName), [header, user, assistant].map((entry) => JSON.stringify(entry)).join('\n') + '\n')
  }
  const query = (providerId: string, extra: Record<string, unknown> = {}) =>
    ({ providerId, cwd, externalSessionId: sessionId, ...extra })
  return { cwd, handlers, writeNative, query }
}

describe('remote history preview source parity', () => {
  it('reads a native-only Pi session in scoped preview, page and full history', async () => {
    const f = fixture([{ providerId: 'pi' }])
    const session = f.handlers
    f.writeNative(`2026-10-01_${sessionId}.jsonl`, 'pi question', 'pi answer')
    const query = f.query('pi', { historyScope: 'session' as const })
    const preview = await session.readHistoryPreview(query)
    const page = await session.readHistoryTurnsPage(query)
    const history = await session.readHistory(query)
    expect(preview).toMatchObject({ status: 'available', source: 'pi_native' })
    expect(page.source).toBe('pi_native')
    if (preview.status !== 'available') throw new Error('preview unavailable')
    expect(preview.turns.map((turn) => turn.userText)).toEqual(['pi question'])
    expect(preview.turns.map((turn) => turn.items.map((item) => item.text))).toEqual(page.turns.map((turn) => turn.items.map((item) => item.text)))
    expect(history.map((turn) => turn.userText)).toEqual(['pi question'])
  })

  it('keeps Pi and Rotom native sources separate when they share the same UUID', async () => {
    const f = fixture([{ providerId: 'rotom' }])
    const session = f.handlers
    f.writeNative(`2026-10-01_${sessionId}.jsonl`, 'rotom question', 'rotom answer')
    const query = f.query('rotom', { historyScope: 'session' as const })
    const preview = await session.readHistoryPreview(query)
    const page = await session.readHistoryTurnsPage(query)
    const history = await session.readHistory(query)
    expect(preview).toMatchObject({ status: 'available', source: 'rotom_native' })
    expect(page.source).toBe('rotom_native')
    if (preview.status !== 'available') throw new Error('preview unavailable')
    expect(preview.turns.map((turn) => turn.userText)).toEqual(['rotom question'])
    expect(history.map((turn) => turn.userText)).toEqual(['rotom question'])
  })

  it('reads a verified legacy pi:rotom profile in scoped preview without exposing its rotom_ file to plain Pi', async () => {
    const f = fixture([{ providerId: 'pi', agentProfileId: 'pi:rotom' }, { providerId: 'pi' }])
    const session = f.handlers
    f.writeNative(`rotom_${sessionId}.jsonl`, 'legacy question', 'legacy answer')
    const query = f.query('pi', { historyScope: 'session' as const, agentProfileId: 'pi:rotom' })
    const preview = await session.readHistoryPreview(query)
    const page = await session.readHistoryTurnsPage(query)
    const history = await session.readHistory(query)
    expect(preview).toMatchObject({ status: 'available', source: 'pi_native' })
    expect(page.source).toBe('pi_native')
    if (preview.status !== 'available') throw new Error('preview unavailable')
    expect(preview.turns.map((turn) => turn.userText)).toEqual(['legacy question'])
    expect(history.map((turn) => turn.userText)).toEqual(['legacy question'])
    const plain = f.query('pi', { historyScope: 'session' as const })
    await expect(session.readHistoryPreview(plain)).resolves.toEqual({ status: 'unavailable', reason: 'no_fast_evidence' })
    await expect(session.readHistoryTurnsPage(plain)).rejects.toThrow('history_unavailable')
  })

  it('reports no fast evidence for ambiguous native files and unknown external sessions', async () => {
    const f = fixture([{ providerId: 'pi' }])
    const session = f.handlers
    f.writeNative(`2026-10-01_${sessionId}.jsonl`, 'first', 'one')
    f.writeNative(`2026-10-02_${sessionId}.jsonl`, 'second', 'two')
    const ambiguous = f.query('pi', { historyScope: 'session' as const })
    await expect(session.readHistoryPreview(ambiguous)).resolves.toEqual({ status: 'unavailable', reason: 'no_fast_evidence' })
    await expect(session.readHistoryTurnsPage(ambiguous)).rejects.toThrow('不唯一')
    const external = f.query('pi', { historyScope: 'session' as const, externalSessionId: '22222222-2222-4222-8222-222222222222' })
    await expect(session.readHistoryPreview(external)).resolves.toEqual({ status: 'unavailable', reason: 'no_fast_evidence' })
    await expect(session.readHistoryTurnsPage(external)).rejects.toThrow('history_session_not_found')
  })
})
