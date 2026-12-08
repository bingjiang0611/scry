import { expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthorityEngine } from './authority-engine'
import { canonicalJson, sha256Hex } from './canonical-json'
import { EventSink } from './event-sink'
import { scopedNativeSessionKey } from './native-session-lookup'

const PEER = 'a'.repeat(64)

it('B3: binding a fresh native session allocates a distinct App session key', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-app-session-key-'))
  const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
  try {
    const nativeSessionId = 'native-session'
    const submitted = {
      runId: 'run-fresh-binding', sessionKey: null, cwd: '/tmp/工作区', provider: 'codex', profile: 'work',
      claimMode: 'immediate' as const, dispatchImmediately: true, promptPreview: 'hello'
    }
    expect(sink.execute({
      type: 'run.submit', commandId: 'submit-fresh-binding', actor: 'system', scope: 'local', at: 1,
      payload: submitted, payloadSha256: sha256Hex(canonicalJson(submitted))
    }).kind).toBe('accepted')
    const bound = {
      runId: submitted.runId, step: 'session_bound' as const, nativeSessionId, attachNative: true as const
    }
    expect(sink.execute({
      type: 'run.effect_result', commandId: 'bind-fresh-session', actor: 'effect:bind', scope: 'system', at: 2,
      payload: bound, payloadSha256: sha256Hex(canonicalJson(bound))
    }).kind).toBe('accepted')

    expect(sink.getRun(submitted.runId)?.sessionKey).toBe(scopedNativeSessionKey({
      sessionId: nativeSessionId,
      provider: submitted.provider,
      profile: submitted.profile,
      cwd: submitted.cwd
    }))
    expect(sink.getRun(submitted.runId)?.sessionKey).not.toBe(nativeSessionId)
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('B3: binds the App run key before the Provider reports a native session', () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-early-app-session-key-'))
  const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
  try {
    const submitted = {
      runId: 'run-early-binding', sessionKey: null, cwd: '/tmp/工作区', provider: 'codex', profile: null,
      claimMode: 'immediate' as const, dispatchImmediately: true, promptPreview: 'hello'
    }
    expect(sink.execute({
      type: 'run.submit', commandId: 'submit-early-binding', actor: 'system', scope: 'local', at: 1,
      payload: submitted, payloadSha256: sha256Hex(canonicalJson(submitted))
    }).kind).toBe('accepted')
    const appBound = { runId: submitted.runId, step: 'session_bound' as const, catalogRunId: 'app-run-key' }
    expect(sink.execute({
      type: 'run.effect_result', commandId: 'bind-app-session', actor: 'effect:bind', scope: 'system', at: 2,
      payload: appBound, payloadSha256: sha256Hex(canonicalJson(appBound))
    }).kind).toBe('accepted')
    expect(sink.getRun(submitted.runId)?.sessionKey).toBe('app-run-key')

    const nativeBound = {
      runId: submitted.runId, step: 'session_bound' as const, catalogRunId: 'app-run-key',
      nativeSessionId: 'native-later', attachNative: true as const
    }
    expect(sink.execute({
      type: 'run.effect_result', commandId: 'bind-native-session', actor: 'effect:bind', scope: 'system', at: 3,
      payload: nativeBound, payloadSha256: sha256Hex(canonicalJson(nativeBound))
    }).kind).toBe('accepted')
    expect(sink.getRun(submitted.runId)?.sessionKey).toBe('app-run-key')
    expect(sink.listEvents().filter((event) => event.type === 'turn.began')).toHaveLength(1)
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('B3: immediate and queued resumes of the same native session share one App key', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-app-queue-key-'))
  const workspace = join(userDataDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const cwd = realpathSync(workspace)
  const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
  const engine = new AuthorityEngine({ sink, leaseOwner: 'daemon:test' })
  try {
    const nativeSessionId = 'native-queued-session'
    const detail = (prompt: string) => JSON.stringify({ providerId: 'codex', cwd, prompt, resume: nativeSessionId })
    const head = await engine.submitAsync({
      peerCertSHA256: PEER,
      grantScope: 'remote',
      commandId: 'resume-head',
      detail: detail('head'),
      immediateDispatch: {
        authorizeWorkspace: (value) => value,
        isPeerAuthorized: () => true,
        isProviderAuthenticating: () => false
      }
    })
    expect(head.kind).toBe('accepted')
    if (head.kind !== 'accepted') return
    const bound = {
      runId: head.runId, step: 'session_bound' as const, nativeSessionId, attachNative: true as const
    }
    expect(sink.execute({
      type: 'run.effect_result', commandId: 'resume-head-bound', actor: 'effect:bind', scope: 'system', at: 2,
      payload: bound, payloadSha256: sha256Hex(canonicalJson(bound))
    }).kind).toBe('accepted')
    const queued = await engine.submitAsync({
      peerCertSHA256: PEER, grantScope: 'remote', commandId: 'resume-queued', detail: detail('queued'), claimMode: 'queued'
    })
    expect(queued.kind).toBe('accepted')
    if (queued.kind !== 'accepted') return
    expect(sink.getRun(head.runId)?.sessionKey).toBe(sink.getRun(queued.runId)?.sessionKey)
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})

it('B3: a resume intent resolves a native id to a distinct App session key', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-app-resume-key-'))
  const workspace = join(userDataDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const cwd = realpathSync(workspace)
  const sink = EventSink.open({ userDataDir, checkpointIntervalMs: 0 })
  const engine = new AuthorityEngine({ sink, leaseOwner: 'daemon:test' })
  try {
    const nativeSessionId = 'native-resume-session'
    const result = await engine.submitAsync({
      peerCertSHA256: PEER,
      grantScope: 'remote',
      commandId: 'resume-native-session',
      detail: JSON.stringify({ providerId: 'codex', profile: 'work', cwd, prompt: 'continue', resume: nativeSessionId })
    })
    expect(result.kind).toBe('accepted')
    if (result.kind !== 'accepted') return
    expect(sink.getRun(result.runId)?.sessionKey).toBe(scopedNativeSessionKey({
      sessionId: nativeSessionId,
      provider: 'codex',
      profile: 'work',
      cwd
    }))
    expect(sink.getRun(result.runId)?.sessionKey).not.toBe(nativeSessionId)
  } finally {
    sink.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})
