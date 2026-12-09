import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import { SubscribeEngine } from './subscribe-engine'
import { SubscribeHub } from './subscribe-hub'
import type { SessionProjectionRow } from './types'

const sessionKey = 'legacy-session'
const cwd = '/tmp/中文工作区'
const firstPage = {
  turns: [{ userText: '导入前的消息', items: [] }, { runId: 'newer-run', userText: '导入后的消息', items: [] }],
  offset: 0,
  totalTurns: 2,
  hasOlder: false,
  completeness: 'complete' as const
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'scry-sub-detail-'))
  const sink = EventSink.open({ userDataDir: dir, fullfsync: false })
  const hub = new SubscribeHub()
  const imported = { sessionKey, cwd, ts: 1, provider: 'codex', profile: 'work', evidence: ['app-sessions:test'] }
  sink.execute({
    type: 'session.import', commandId: 'import-legacy', actor: 'system', scope: 'system', at: 1,
    payload: imported, payloadSha256: sha256Hex(canonicalJson(imported))
  })
  const run = { runId: 'newer-run', sessionKey, provider: 'codex', profile: 'work', cwd, claimMode: 'immediate' as const }
  sink.execute({
    type: 'run.submit', commandId: 'submit-newer', actor: 'system', scope: 'local', at: 2,
    payload: run, payloadSha256: sha256Hex(canonicalJson(run))
  })
  return {
    sink,
    hub,
    close: () => {
      hub.close()
      sink.close()
      rmSync(dir, { recursive: true, force: true })
    }
  }
}

it('includes the host history page with an imported session’s new turns in one snapshot', async () => {
  const { sink, hub, close } = fixture()
  try {
    const readFirstPage = vi.fn(async (_session: SessionProjectionRow) => firstPage)
    const engine = new SubscribeEngine({
      sink, hub, hostId: 'host', grantScope: () => 'local', authorizePeer: () => undefined, readFirstPage
    })
    const reply = await engine.subscribe('local', { views: ['detail'], session: { sessionKey }, waitMs: 0 })
    expect(reply).toMatchObject({
      mode: 'snapshot',
      snapshot: {
        detail: {
          legacyBefore: true, firstPage,
          turns: [{ runId: 'newer-run', ordinal: 1, ordinalOrigin: 'since_import' }]
        }
      }
    })
    expect(readFirstPage).toHaveBeenCalledTimes(1)
    expect(readFirstPage.mock.calls[0]?.[0]).toMatchObject({ sessionKey, cwd, provider: 'codex', profile: 'work' })
    expect(sink.verifyReplayConsistency()).toEqual({ matches: true })
  } finally {
    close()
  }
})

it('checks the session authority before reading the page and after awaiting it', async () => {
  const { sink, hub, close } = fixture()
  try {
    let canRead = false
    const readFirstPage = vi.fn(async () => {
      canRead = false
      return firstPage
    })
    const engine = new SubscribeEngine({
      sink, hub, hostId: 'host', grantScope: () => 'remote', authorizePeer: () => undefined,
      remoteCwdAuthorizer: () => () => canRead, readRemoteFirstPage: readFirstPage
    })
    const request = { views: ['detail' as const], session: { sessionKey }, waitMs: 0 }
    await expect(engine.subscribe('remote', request)).resolves.toMatchObject({
      mode: 'snapshot', snapshot: { detail: { turns: [] } }
    })
    expect(readFirstPage).not.toHaveBeenCalled()
    canRead = true
    await expect(engine.subscribe('remote', request)).resolves.toMatchObject({
      mode: 'snapshot', snapshot: { detail: { turns: [] } }
    })
    expect(readFirstPage).toHaveBeenCalledTimes(1)
  } finally {
    close()
  }
})

// D6/G7: the first bodies page and the `d6:` cursor are one window. A device that continues an older
// page sends the cursor it holds, the host serves the page below it, and the cursor that comes back
// describes the history list the page came from — the host's own offset, never a projected turn count.
it('serves the page below the d6 cursor and returns the cursor that follows it', async () => {
  const { sink, hub, close } = fixture()
  try {
    const readRemoteFirstPage = vi.fn(async (_peer: string, _session: unknown, _format: unknown, _signal: unknown, _cursor: unknown) => ({
      kind: 'remoteHistory' as const,
      history: {
        turns: [{ runId: 'newer-run', userText: '较早的一轮', items: [], done: true }],
        hasOlder: true, before: 12, source: 'trace_archive' as const, status: 'available' as const
      }
    }))
    const engine = new SubscribeEngine({
      sink, hub, hostId: 'host', grantScope: () => 'remote', authorizePeer: () => undefined,
      remoteCwdAuthorizer: () => () => true, readRemoteFirstPage
    })
    const reply = await engine.subscribe('remote', {
      views: ['detail'], session: { sessionKey }, waitMs: 0, detailCursor: 'd6:h12'
    })
    expect(readRemoteFirstPage).toHaveBeenCalledTimes(1)
    expect(readRemoteFirstPage.mock.calls[0]?.[4]).toBe('d6:h12')
    expect(reply).toMatchObject({ mode: 'snapshot', snapshot: { detail: { nextCursor: 'd6:h12' } } })
  } finally {
    close()
  }
})

it('drops the cursor when the served page is the oldest, instead of promising another page', async () => {
  const { sink, hub, close } = fixture()
  try {
    const readRemoteFirstPage = vi.fn(async (_peer: string, _session: unknown, _format: unknown, _signal: unknown, _cursor: unknown) => ({
      kind: 'remoteHistory' as const,
      history: {
        turns: [{ runId: 'newer-run', userText: '最后一轮', items: [], done: true }],
        hasOlder: false, source: 'trace_archive' as const, status: 'available' as const
      }
    }))
    const engine = new SubscribeEngine({
      sink, hub, hostId: 'host', grantScope: () => 'remote', authorizePeer: () => undefined,
      remoteCwdAuthorizer: () => () => true, readRemoteFirstPage
    })
    const reply = await engine.subscribe('remote', { views: ['detail'], session: { sessionKey }, waitMs: 0 })
    expect(reply.mode).toBe('snapshot')
    if (reply.mode !== 'snapshot') return
    expect(reply.snapshot.detail?.nextCursor).toBeUndefined()
    expect(reply.snapshot.detail?.firstPage).toBeDefined()
  } finally {
    close()
  }
})
