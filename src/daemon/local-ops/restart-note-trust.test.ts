import 'reflect-metadata'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { canonicalJson, sha256Hex } from '../../host-runtime/orchestration/canonical-json'
import type { EventSink } from '../../host-runtime/orchestration/event-sink'
import { bindNativeSession } from '../../host-runtime/orchestration/native-session-bindings'
import { ConversationStore } from '../../main/conversation-store'
import { RunRegistry } from '../../main/run-registry'
import { cleanupTempDirs, tempDir } from '../host-process.fixtures'
import { startTestDaemon } from '../host-process.harness'
import { attachDaemonOrchestrationAuthority } from '../orchestration-authority'
import { RESTART_BACKGROUND_NOTE, storeRestartBackgroundNotes } from '../restart-background-note'
import { CONTINUE_AFTER_RESTART_PROMPT, restartNoteLocalOps } from './restart-note'

afterEach(() => {
  vi.unstubAllEnvs()
  cleanupTempDirs()
})

function seed(sink: EventSink, cwd: string, sessionKey = 'native-session') {
  const runId = `source-${sessionKey}`
  const payload = {
    runId, sessionKey, provider: 'codex', profile: null, cwd,
    claimMode: 'immediate' as const, dispatchImmediately: true, permissionMode: 'default' as const
  }
  expect(sink.execute({
    type: 'run.submit', actor: 'user:local', scope: 'local', at: Date.now(), commandId: `submit-${runId}`,
    payload, payloadSha256: sha256Hex(canonicalJson(payload))
  }).kind).toBe('accepted')
  const settled = { runId, step: 'settled' as const }
  expect(sink.execute({
    type: 'run.effect_result', actor: 'system', scope: 'system', at: Date.now(), commandId: `settle-${runId}`,
    payload: settled, payloadSha256: sha256Hex(canonicalJson(settled))
  }).kind).toBe('accepted')
  bindNativeSession(sink, { provider: 'codex', profile: null, sessionId: sessionKey, cwd }, sessionKey)
  storeRestartBackgroundNotes(sink.handle.db, [{ sessionKey, sourceRunId: runId }])
  return { sessionId: sessionKey, providerId: 'codex', cwd }
}

async function open(userDataDir: string) {
  const conversationStore = new ConversationStore(userDataDir)
  return attachDaemonOrchestrationAuthority({
    userDataDir, env: {}, conversationStore: () => conversationStore, runs: new RunRegistry(),
    requestRunStop: () => false, log: () => undefined, maintenanceIntervalMs: null
  })
}

async function fixture() {
  const cwd = realpathSync(tempDir())
  const userData = tempDir()
  const config = join(cwd, '.codex', 'config.toml')
  mkdirSync(join(cwd, '.codex'))
  writeFileSync(config, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["before"]\n')
  const authority = await open(userData)
  const { sink } = authority
  const ref = seed(sink, cwd)
  const pump = vi.fn()
  const group = restartNoteLocalOps({
    orchestrationReader: () => sink, runAdmission: () => authority,
    workspace: { resolveRemoteProjectDirectory: (path: string) => path },
    pumpOrchestration: pump
  } as never)
  return { authority, sink, ref, pump, config, userData, press: group['agent:continueAfterRestart']!, note: group['agent:restartNote']! }
}

describe('restart continuation admission', () => {
  it('keeps the note and rolls back the run and outbox if the trust baseline cannot be saved', async () => {
    const { authority, sink, ref, pump, press, note } = await fixture()
    try {
      const db = sink.handle.db
      const originalOutbox = sink.listOutbox()
      db.exec(`CREATE TEMP TRIGGER fail_baseline BEFORE INSERT ON orch_meta
        WHEN NEW.key LIKE 'mcp-trust-baseline:%' BEGIN SELECT RAISE(ABORT, 'baseline write refused'); END`)
      expect(await press(ref)).toMatchObject({ ok: false })
      expect(await note(ref)).toEqual({ resolved: true, pending: true, canContinue: true })
      expect(sink.listEvents().filter((event) => event.type === 'run.intent_recorded')).toHaveLength(1)
      expect(sink.listOutbox()).toEqual(originalOutbox)
      expect(pump).not.toHaveBeenCalled()
      db.exec('DROP TRIGGER fail_baseline')
      const result = await press(ref) as { ok: boolean; runId: string }
      expect(result.ok).toBe(true)
      expect(sink.getMeta(`mcp-trust-baseline:${result.runId}`)).toBeDefined()
      expect(await note(ref)).toEqual({ resolved: true, pending: false })
      expect(pump).toHaveBeenCalledTimes(1)
    } finally { await authority.close() }
  })

  it.each([false, true])('rechecks the original trust snapshot after reopening (changed=%s)', async (changed) => {
    const { authority, ref, userData, config, press } = await fixture()
    const result = await press(ref) as { ok: boolean; runId: string }
    await authority.close()
    expect(result.ok).toBe(true)
    if (changed) writeFileSync(config, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["after"]\n')
    const reopened = await open(userData)
    try {
      const row = reopened.sink.listOutbox().find((entry) => entry.runId === result.runId)
      expect(row?.state).toBe('pending')
      const detail = (row!.payload.body as { inline: string }).inline
      const checked = reopened.hooks.beforeDispatch({
        runId: result.runId, detail, grantScope: 'remote', isPeerAuthorized: () => false,
        authorizeWorkspace: (value) => value, isProviderAuthenticating: () => false
      })
      if (changed) expect(checked).toMatchObject({ ok: false, action: 'fail', reason: 'trust_gate_rejected' })
      else expect(checked).toEqual({ ok: true })
      expect(reopened.sink.getRun(result.runId)?.lifecycle).toBe(changed ? 'failed' : 'dispatched')
    } finally { await reopened.close() }
  })

  it('scopes identical restart notes to their own native session', async () => {
    const { authority, sink, ref, press } = await fixture()
    try {
      const other = seed(sink, ref.cwd, 'another-session')
      const first = await press(ref) as { ok: boolean; runId: string }
      const second = await press(other) as { ok: boolean; runId: string }
      expect(first.ok && second.ok).toBe(true)
      expect(first.runId).not.toBe(second.runId)
      expect(sink.getRun(first.runId)?.sessionKey).toBe(ref.sessionId)
      expect(sink.getRun(second.runId)?.sessionKey).toBe(other.sessionId)
      const pending = sink.listOutbox().filter((item) =>
        item.kind === 'provider.run.start' && item.state === 'pending' && [first.runId, second.runId].includes(item.runId ?? '')
      )
      expect(pending).toHaveLength(2)
    } finally { await authority.close() }
  })

  it('reaches the original native session through the daemon without taking a wider remote override', async () => {
    const inputs = join(tempDir(), 'inputs.jsonl')
    writeFileSync(inputs, '')
    vi.stubEnv('SCRY_ELECTRON_SMOKE_INPUTS', inputs)
    vi.stubEnv('SCRY_REMOTE_PERMISSION_MODE', 'full_access')
    const daemon = await startTestDaemon()
    try {
      const sink = daemon.host.orchestrationAuthority!.sink
      const ref = seed(sink, daemon.workspace)
      const offer = await daemon.localOp('restartNote', 'restartNote', [ref])
      expect(offer.result).toEqual({ resolved: true, pending: true, canContinue: true })
      expect(readFileSync(inputs, 'utf8')).toBe('')
      const response = await daemon.localOp('restartNote', 'continueAfterRestart', [ref])
      expect(response.error).toBeUndefined()
      expect(response.result).toMatchObject({ ok: true })
      await expect.poll(() => sink.getRun(response.result.runId)?.lifecycle, { timeout: 10_000 })
        .toMatch(/^(settled|failed|cancelled)$/)
      expect(sink.getRun(response.result.runId)?.lifecycle).toBe('settled')
      const consumed = await daemon.localOp('restartNote', 'restartNote', [ref])
      expect(consumed.result).toEqual({ resolved: true, pending: false })
      expect(readFileSync(inputs, 'utf8').trim().split('\n').map((line) => JSON.parse(line))).toMatchObject([{
        providerId: 'codex', prompt: CONTINUE_AFTER_RESTART_PROMPT, resume: ref.sessionId, permissionMode: 'default',
        outgoingPrompt: `${RESTART_BACKGROUND_NOTE}\n\n${CONTINUE_AFTER_RESTART_PROMPT}`
      }])
    } finally { await daemon.dispose() }
  }, 30_000)
})
