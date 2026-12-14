import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import { EventSink } from '../../host-runtime/orchestration/event-sink'
import type { OrchestrationCommand } from '../../host-runtime/orchestration/orchestrator'
import { hostQueueLocalOps } from './host-queue'
import { restartNoteLocalOps } from './restart-note'

let dirs: string[] = []
afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs = []
})

type Command = OrchestrationCommand extends infer C ? (C extends OrchestrationCommand ? Pick<C, 'type' | 'payload'> : never) : never

function apply(sink: EventSink, at: number, command: Command) {
  return sink.execute({
    ...command, commandId: `w29:${at}`, actor: 'system', scope: 'system', at,
    payloadSha256: sha256Hex(canonicalJson(command.payload))
  })
}

/**
 * The identity a run is recorded with is the identity the host then looks it up by. Both operations
 * are read through the same run path the App drives: submit, then the Provider's native session id
 * arrives and is attached.
 */
function recordRun(input: { userData: string; provider: string; profile: string; cwd: string; nativeSessionId: string }) {
  const sink = EventSink.open({ userDataDir: input.userData, fullfsync: false })
  const deps = { orchestrationReader: () => sink, userDataDir: input.userData } as never
  const submitted = apply(sink, 10, {
    type: 'run.submit',
    payload: {
      runId: 'w29-run-1', sessionKey: null, cwd: input.cwd, provider: input.provider,
      profile: input.profile, claimMode: 'immediate', dispatchImmediately: true
    }
  })
  expect(submitted.kind).toBe('accepted')
  const bound = apply(sink, 11, {
    type: 'run.effect_result',
    payload: {
      runId: 'w29-run-1', step: 'session_bound', nativeSessionId: input.nativeSessionId,
      attachNative: true, catalogRunId: 'w29-app-run-1'
    }
  })
  expect(bound.kind).toBe('accepted')
  return {
    sink,
    hostQueue: hostQueueLocalOps(deps)['agent:hostQueue'],
    restartNote: restartNoteLocalOps(deps)['agent:restartNote']
  }
}

function store(): string {
  const dir = mkdtempSync(join(tmpdir(), 'scry-w29-real-path-'))
  dirs.push(dir)
  return dir
}

describe('the host finds a session by the identity its run was recorded with', () => {
  it('answers agent:hostQueue and agent:restartNote after the run path wrote the binding', async () => {
    const userData = store()
    const { sink, hostQueue, restartNote } = recordRun({
      userData, provider: 'codex', profile: 'work', cwd: '/w29/ws', nativeSessionId: 'w29-native-1'
    })
    expect(sink.handle.db.prepare('SELECT provider, profile, cwd, native_id FROM orch_binding').all())
      .toEqual([{ provider: 'codex', profile: 'work', cwd: '/w29/ws', native_id: 'w29-native-1' }])
    const identity = { sessionId: 'w29-native-1', providerId: 'codex', agentProfileId: 'work', cwd: '/w29/ws' }
    expect(await hostQueue(identity)).toMatchObject({ resolved: true, entries: [] })
    expect(await restartNote(identity)).toEqual({ resolved: true, pending: false })
  })

  it('still refuses an identity the binding table cannot match', async () => {
    const userData = store()
    const { hostQueue, restartNote } = recordRun({
      userData, provider: 'codex', profile: 'work', cwd: '/w29/ws', nativeSessionId: 'w29-native-2'
    })
    const wrongProfile = { sessionId: 'w29-native-2', providerId: 'codex', agentProfileId: 'other', cwd: '/w29/ws' }
    expect(await hostQueue(wrongProfile)).toEqual({ resolved: false, entries: [] })
    expect(await restartNote(wrongProfile)).toEqual({ resolved: false, pending: false })
  })
})
