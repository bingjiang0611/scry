import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, sha256Hex } from '../host-runtime/orchestration/canonical-json'
import { EventSink } from '../host-runtime/orchestration/event-sink'
import { createOrchestrationCatalogAccess } from './orchestration-catalog-access'

const PEER = `peer:${'c'.repeat(64)}`
let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

function sinkWithSession(): EventSink {
  const userData = mkdtempSync(join(tmpdir(), 'scry-d4-del-'))
  dirs.push(userData)
  const sink = EventSink.open({ userDataDir: userData, authorizedActors: [PEER] })
  const payload = {
    sessionKey: 'native-1',
    provider: 'codex',
    profile: null,
    cwd: '/tmp/ws',
    ts: 1,
    catalog: { nativeSessionId: 'native-1', projectCwd: '/tmp/ws', preview: null }
  }
  sink.execute({
    type: 'session.import',
    commandId: 'import-1',
    actor: 'system',
    scope: 'system',
    at: 1,
    payload: payload as never,
    payloadSha256: sha256Hex(canonicalJson(payload))
  })
  return sink
}

// D4: a delete asked for by a device must name that device on the tombstone event, not the host.

describe('D4: delete records the caller', () => {
  it('records the device as the actor of the tombstone', () => {
    const sink = sinkWithSession()
    try {
      const access = createOrchestrationCatalogAccess(() => sink)
      const outcome = access.deleteNative(
        { providerId: 'codex', cwd: '/tmp/ws', externalSessionId: 'native-1' } as never,
        new Set(),
        PEER
      )
      expect(outcome.status).toBe('deleted')
      const event = sink.listEvents().find((row) => row.type === 'session.deleted')
      expect(event?.actor).toBe(PEER)
      expect(event?.commandId).toMatch(/^session-delete:/)
      expect(sink.getReceipt(event!.commandId!, PEER)).toMatchObject({ type: 'session.delete', status: 'accepted' })
      expect(sink.getSession('native-1')).toBeUndefined()
    } finally { sink.close() }
  })

  it('keeps the host actor when no caller is given', () => {
    const sink = sinkWithSession()
    try {
      const access = createOrchestrationCatalogAccess(() => sink)
      access.deleteNative({ providerId: 'codex', cwd: '/tmp/ws', externalSessionId: 'native-1' } as never, new Set())
      expect(sink.listEvents().find((row) => row.type === 'session.deleted')?.actor).toBe('system')
    } finally { sink.close() }
  })

  it('reuses the authority command receipt when a device retries the same delete', () => {
    const sink = sinkWithSession()
    try {
      const access = createOrchestrationCatalogAccess(() => sink)
      const ref = { providerId: 'codex', cwd: '/tmp/ws', externalSessionId: 'native-1' } as never
      expect(access.deleteNative(ref, new Set(), PEER).status).toBe('deleted')
      expect(access.deleteNative(ref, new Set(), PEER).status).toBe('deleted')
      const events = sink.listEvents().filter((row) => row.type === 'session.deleted')
      expect(events).toHaveLength(1)
      expect(sink.getReceipt(events[0]!.commandId!, PEER)).toMatchObject({ status: 'accepted' })
    } finally { sink.close() }
  })

  it('rejects a delete from an actor the authority has not authorized', () => {
    const sink = sinkWithSession()
    try {
      const access = createOrchestrationCatalogAccess(() => sink)
      const outcome = access.deleteNative(
        { providerId: 'codex', cwd: '/tmp/ws', externalSessionId: 'native-1' } as never,
        new Set(),
        `peer:${'d'.repeat(64)}`
      )
      expect(outcome).toEqual({ status: 'unavailable', error: 'invalid_target' })
      expect(sink.listEvents().some((row) => row.type === 'session.deleted')).toBe(false)
      expect(sink.getSession('native-1')).toBeDefined()
    } finally { sink.close() }
  })
})
