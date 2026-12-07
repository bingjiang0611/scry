import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ActiveRun } from '../../shared/trace'
import type { TraceArchive } from '../transcript-archive'
import { registerLoadSessionHandler, type LoadSessionDependencies } from './history-load'
import { readSessionArchive } from './history-archive'

vi.mock('./history-archive', () => ({ readSessionArchive: vi.fn() }))
vi.mock('./history-catalog', () => ({
  readHistoryCatalogEntry: (context: { externalSessionId: string }) => ({
    session: {}, projection: { sessionKey: context.externalSessionId, revSeq: 1 }, cwd: '/repo', matches: 1, workspaceMissing: false
  })
}))

const dirs: string[] = []
afterEach(() => {
  vi.mocked(readSessionArchive).mockReset()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const archive = (...runIds: string[]): TraceArchive => ({
  version: 3, cwd: '/repo', sessionId: 'session', providerId: 'opencode',
  turns: runIds.map((runId) => ({
    runId, userText: runId, done: true, ts: 1,
    items: [{ id: `${runId}-reply`, runId, ts: '2026-12-07T00:00:00Z', kind: 'model' as const, stage: 'text' as const, text: `reply ${runId}` }]
  }))
})

function loadSession(run: ActiveRun) {
  const dir = mkdtempSync(join(tmpdir(), 'scry-history-load-'))
  dirs.push(dir)
  let listener: ((event: unknown, ...args: unknown[]) => Promise<unknown>) | undefined
  let revision = 0
  let controller: AbortController | null = null
  let cache: unknown = null
  const deps = {
    handleTrusted: (_channel: string, handler: never) => { listener = handler },
    appSessionStore: () => ({ load: () => [] }),
    getLoadSessionAbortController: () => controller,
    setLoadSessionAbortController: (next: AbortController | null) => { controller = next },
    nextLoadSessionRevision: () => ++revision,
    getLoadSessionRevision: () => revision,
    getSessionHistoryCache: () => cache,
    setSessionHistoryCache: (next: unknown) => { cache = next },
    providerContextKey: () => 'context',
    resolveKnownProjectDirectory: (cwd: string) => cwd,
    providerRegistry: { enrichSession: (_context: unknown, turns: unknown) => turns },
    getRuns: () => ({
      unsettledStates: () => [run],
      get: () => ({ control: { settled: Promise.resolve() } })
    }),
    rememberProject: () => undefined,
    homeDir: dir,
    userDataDir: dir,
    isShuttingDown: () => false,
    applySelection: () => undefined,
    pageWithHookCommands: (page: unknown) => page,
    markIncompleteArchivePage: (page: unknown) => page,
    sessionHistoryCacheKey: () => 'key'
  } as unknown as LoadSessionDependencies
  registerLoadSessionHandler(deps)
  return listener!({}, { providerId: 'opencode', cwd: '/repo', externalSessionId: 'session' }) as Promise<{
    turns: { runId: string }[]; projection?: { activeRun: ActiveRun | null }
  } | null>
}

it('reads the page again when a run of the session ends while its turns are being read', async () => {
  const run: ActiveRun = { runId: 'run-9', providerId: 'opencode', cwd: '/repo', externalSessionId: 'session', userText: 'run-9', items: [], done: false }
  vi.mocked(readSessionArchive)
    // The run is active when the read starts and ends before the active-run check.
    .mockImplementationOnce(async () => { run.done = true; return { archivePage: null, archived: archive('run-8') } })
    .mockImplementationOnce(async () => ({ archivePage: null, archived: archive('run-8', 'run-9') }))
  const page = await loadSession(run)
  expect(readSessionArchive).toHaveBeenCalledTimes(2)
  expect(page?.turns.map((turn) => turn.runId)).toEqual(['run-8', 'run-9'])
  expect(page?.projection?.activeRun).toBeNull()
})

it('reads once when the run is still active or already in the page', async () => {
  const active: ActiveRun = { runId: 'run-9', providerId: 'opencode', cwd: '/repo', externalSessionId: 'session', userText: 'run-9', items: [], done: false }
  vi.mocked(readSessionArchive).mockResolvedValueOnce({ archivePage: null, archived: archive('run-8') })
  expect((await loadSession(active))?.projection?.activeRun).toMatchObject({ runId: 'run-9' })
  expect(readSessionArchive).toHaveBeenCalledTimes(1)

  vi.mocked(readSessionArchive).mockReset()
  const ended: ActiveRun = { ...active, done: false }
  vi.mocked(readSessionArchive).mockImplementationOnce(async () => { ended.done = true; return { archivePage: null, archived: archive('run-8', 'run-9') } })
  expect((await loadSession(ended))?.turns.map((turn) => turn.runId)).toEqual(['run-8', 'run-9'])
  expect(readSessionArchive).toHaveBeenCalledTimes(1)
})

it('reads at most twice when the ended run never reaches the archive', async () => {
  const run: ActiveRun = { runId: 'run-9', providerId: 'opencode', cwd: '/repo', externalSessionId: 'session', userText: 'run-9', items: [], done: false }
  vi.mocked(readSessionArchive).mockImplementation(async () => { run.done = true; return { archivePage: null, archived: archive('run-8') } })
  expect((await loadSession(run))?.turns.map((turn) => turn.runId)).toEqual(['run-8'])
  expect(readSessionArchive).toHaveBeenCalledTimes(2)
})
