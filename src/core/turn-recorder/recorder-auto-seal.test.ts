import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateAgentTurnRecord } from '../../shared/turn-record'
import * as hostProcess from './host-process'
import { readJson } from './io'
import { encodeHookEnvironment } from './commit-environment'
import { listenRecorderDaemon } from './daemon-listen'
import {
  daemonRequest,
  HOOK_EVENT_PATH,
  PROTOCOL_VERSION,
  RECORDER_VERSION_HEADER
} from './daemon-transport'
import { handleRecorderHook, recoverRecorder } from './recorder'
import {
  resolveAutoSealQuietThreshold,
  TEST_AUTO_SEAL_MARKER,
  TEST_AUTO_SEAL_MODE_ENV,
  TEST_AUTO_SEAL_QUIET_MS_ENV
} from './recorder-stale-open'
import {
  recorderOpenPath,
  recorderSessionRoot,
  STALE_OPEN_TURN_QUIET_MS,
  type RecorderOpenTurnState
} from './runtime-state'
import { startSessionCapture } from './session-capture'
import type { CaptureInboxContract, SessionCaptureContext } from './session-capture-contract'
import { commitRecord, drainCommitNotifications, exportRecords, listRecords, RECORDER_VERSION, stableHash } from './store'

const MINUTE = 60_000
const DEAD_PID = 999_999
const roots: string[] = []
const spawned: ChildProcess[] = []
const handles: Array<{ close(): Promise<void> }> = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const handle of handles.splice(0)) {
    await handle.close().catch(() => undefined)
  }
  for (const child of spawned.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
  }
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

async function createWorkspace(prefix = 'scry-auto-seal-'): Promise<{ root: string; dataRoot: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)))
  roots.push(root)
  const dataRoot = join(root, '.scry')
  await mkdir(dataRoot, { recursive: true })
  await writeFile(join(root, 'scry.config.json'), `${JSON.stringify({
    schemaVersion: 1,
    workspaceId: randomUUID(),
    turnRecorder: { enabled: true, dataDir: '.scry', capture: { diff: false } }
  })}\n`)
  return { root, dataRoot }
}

async function spawnFakeCodexHost(root: string): Promise<{
  host: ChildProcess
  childPid: number
  killHost: () => Promise<void>
}> {
  const hostScript = join(root, 'codex.mjs')
  await writeFile(hostScript, [
    "import { spawn } from 'node:child_process'",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' })",
    "child.once('spawn', () => { process.stdout.write(`${child.pid}\\n`) })",
    "setInterval(() => {}, 60000)"
  ].join('\n'))
  const host = spawn(process.execPath, [hostScript], { stdio: ['ignore', 'pipe', 'ignore'] })
  spawned.push(host)
  const childPid = await new Promise<number>((resolve, reject) => {
    let buffer = ''
    host.stdout!.on('data', chunk => {
      buffer += String(chunk)
      const line = buffer.split('\n')[0]?.trim()
      if (line && /^\d+$/.test(line)) resolve(Number(line))
    })
    host.once('error', reject)
    host.once('exit', code => reject(new Error(`fake codex host exited early: ${code}`)))
  })
  const killHost = async (): Promise<void> => {
    try { process.kill(childPid, 'SIGKILL') } catch {}
    if (host.exitCode === null && host.signalCode === null) {
      await new Promise<void>(resolve => {
        host.once('exit', () => resolve())
        host.kill('SIGKILL')
      })
    }
  }
  return { host, childPid, killHost }
}

async function backdateSession(
  root: string,
  provider: 'codex' | 'qoder',
  sessionId: string,
  minutes: number,
  transcriptPath?: string
): Promise<void> {
  const at = new Date(Date.now() - minutes * MINUTE)
  if (transcriptPath) await utimes(transcriptPath, at, at)
  const sessionDir = recorderSessionRoot(join(root, '.scry'), provider, sessionId)
  await utimes(recorderOpenPath(sessionDir), at, at)
  const turns = await readdir(join(sessionDir, 'turns')).catch(() => [] as string[])
  for (const turn of turns) {
    const eventsDir = join(sessionDir, 'turns', turn, 'events')
    for (const name of await readdir(eventsDir).catch(() => [] as string[])) {
      await utimes(join(eventsDir, name), at, at)
    }
  }
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 15_000, stepMs = 100): Promise<T> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await fn()
    if (value !== undefined) return value
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  throw new Error(`timed out after ${timeoutMs}ms`)
}

async function writeExternalInboxEntry(
  inbox: CaptureInboxContract,
  entry: Record<string, unknown>,
  seq: number
): Promise<string> {
  await mkdir(dirname(inbox.attentionLockPath), { recursive: true, mode: 0o700 })
  await mkdir(inbox.attentionLockPath, { mode: 0o700 })
  try {
    await writeFile(
      join(inbox.attentionLockPath, 'owner.json'),
      `${JSON.stringify({ pid: process.pid, createdAt: Date.now(), token: randomUUID() })}\n`
    )
    await mkdir(dirname(inbox.attentionMarkerPath), { recursive: true, mode: 0o700 })
    await writeFile(inbox.attentionMarkerPath, '', { flag: 'wx' }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error
    })
    await mkdir(inbox.directory, { recursive: true, mode: 0o700 })
    await writeFile(inbox.sequencePath, `${seq}\n`)
    const millis = String(Date.parse(String(entry.arrivedAt))).padStart(15, '0')
    const target = join(inbox.directory, `${millis}-${String(seq).padStart(9, '0')}-${randomUUID()}.json`)
    await writeFile(target, `${JSON.stringify(entry)}\n`)
    return target
  } finally {
    await rm(inbox.attentionLockPath, { recursive: true, force: true })
  }
}

describe('dead-host auto-sealing', () => {
  it('auto-seals via live daemon after SIGKILL, preserves last activity time, logs test override, and delivers through commit hook', async () => {
    const { root, dataRoot } = await createWorkspace()
    await writeFile(join(dataRoot, TEST_AUTO_SEAL_MARKER), 'test\n')
    const deliveredLog = join(root, 'delivered.jsonl')
    const hookScript = join(root, 'commit-hook.mjs')
    await writeFile(hookScript, [
      `#!${process.execPath}`,
      "import { appendFileSync, readFileSync } from 'node:fs'",
      "const payload = readFileSync(0, 'utf8').trim()",
      `appendFileSync(${JSON.stringify(deliveredLog)}, payload + '\\n')`
    ].join('\n'))
    await chmod(hookScript, 0o755)

    const fingerprint = 'auto-seal-hook-v1'
    const socketPath = join(dataRoot, 'auto-seal.sock')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SCRY_RECORDER_SOCKET: socketPath,
      SCRY_RECORDER_COMMIT_HOOK: hookScript,
      SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT: fingerprint,
      [TEST_AUTO_SEAL_MODE_ENV]: '1',
      [TEST_AUTO_SEAL_QUIET_MS_ENV]: '600'
    }

    const daemon = await listenRecorderDaemon({
      workspace: root,
      socketPath,
      env,
      recoveryPollMs: 100,
      maxRecoveryPollMs: 250
    })
    handles.push(daemon)

    const fake = await spawnFakeCodexHost(root)
    const sessionId = 'codex-sigkill-session'
    const promptAt = new Date(Date.now() - 5_000).toISOString()
    const toolAt = new Date(Date.now() - 2_000).toISOString()

    const sendHook = async (event: string, payload: Record<string, unknown>): Promise<void> => {
      const response = await daemonRequest(socketPath, {
        method: 'POST',
        path: HOOK_EVENT_PATH,
        headers: {
          'x-scry-protocol': PROTOCOL_VERSION,
          [RECORDER_VERSION_HEADER]: RECORDER_VERSION,
          'x-scry-provider': 'codex',
          'x-scry-event': event,
          'x-scry-client-pid': String(fake.childPid),
          'content-type': 'application/octet-stream'
        },
        body: encodeHookEnvironment(env, payload),
        timeoutMs: 5_000
      })
      expect(response.statusCode).toBe(200)
    }

    await sendHook('UserPromptSubmit', { session_id: sessionId, turn_id: 'turn-1', prompt: 'run build', timestamp: promptAt })
    await sendHook('PreToolUse', {
      session_id: sessionId,
      turn_id: 'turn-1',
      tool_name: 'Bash',
      tool_use_id: 'tool-1',
      tool_input: { command: 'npm test' },
      timestamp: toolAt
    })

    const openPath = recorderOpenPath(recorderSessionRoot(dataRoot, 'codex', sessionId))
    const opened = await readJson<RecorderOpenTurnState>(openPath)
    expect(opened?.hostSource).toBe('provider-truncated')
    expect(opened?.host?.map(item => item.pid)).toEqual([fake.childPid, fake.host.pid])
    expect(opened?.host?.map(item => item.pid)).not.toContain(process.pid)

    await fake.killHost()

    const sealed = await waitFor(async () => {
      const records = await listRecords(dataRoot)
      return records[0]
    })

    expect(validateAgentTurnRecord(sealed).ok).toBe(true)
    expect(sealed.status).toBe('interrupted')
    expect(sealed.completedAt).toBe(toolAt)
    expect(sealed.termination?.quality).toBe('estimated')
    expect(sealed.termination?.value?.reason).toBe('expired')
    expect(sealed.termination?.value?.cause).toBe('host_exited')
    expect(sealed.termination?.value?.completedAtSource).toBe('last_observed_activity')
    expect(sealed.termination?.value?.observedAt).toBeTruthy()
    expect(Date.parse(sealed.termination!.value!.observedAt!)).toBeGreaterThan(Date.parse(toolAt))
    expect(sealed.termination?.omissionReason).toContain('test quiet threshold override 600ms')
    await waitFor(async () => (await readJson<RecorderOpenTurnState>(openPath)) === null ? true : undefined)

    const deliveredLines = await waitFor(async () => {
      const content = await readFile(deliveredLog, 'utf8').catch(() => '')
      const lines = content.split('\n').filter(Boolean)
      return lines.length > 0 ? lines : undefined
    })
    expect(deliveredLines.some(line => line.includes(sealed.recordId))).toBe(true)

    const deliveryState = await waitFor(async () => {
      const state = await readJson<{ ackedThrough?: number }>(
        join(dataRoot, 'notifications', 'commit-hooks', `${stableHash(fingerprint)}.json`)
      )
      return state && (state.ackedThrough ?? 0) >= sealed.sequence ? state : undefined
    })
    expect(deliveryState.ackedThrough).toBeGreaterThanOrEqual(sealed.sequence)

    const daemonLog = await readFile(join(dataRoot, 'logs', 'daemon.log'), 'utf8')
    expect(daemonLog).toContain('WARN auto-seal test quiet threshold active (600ms')
    const recorderLog = await readFile(join(dataRoot, 'logs', 'recorder.log'), 'utf8')
    expect(recorderLog).toContain('WARN auto-seal test quiet threshold active (600ms')
    expect(recorderLog).toContain('reason=expired cause=host_exited')
  }, 30_000)

  it('does not auto-seal while the host is alive during a long silent tool call and keeps later events in the same turn', async () => {
    const { root, dataRoot } = await createWorkspace()
    await writeFile(join(dataRoot, TEST_AUTO_SEAL_MARKER), 'test\n')
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      [TEST_AUTO_SEAL_MODE_ENV]: '1',
      [TEST_AUTO_SEAL_QUIET_MS_ENV]: '500'
    }
    const fake = await spawnFakeCodexHost(root)
    const sessionId = 'codex-long-tool-session'
    const t0 = new Date(Date.now() - 4_000).toISOString()
    const t1 = new Date(Date.now() - 3_000).toISOString()

    await handleRecorderHook({
      provider: 'codex',
      event: 'UserPromptSubmit',
      workspace: root,
      env,
      ancestryFromPid: fake.childPid,
      payload: { session_id: sessionId, turn_id: 'turn-long', prompt: 'run slow suite', timestamp: t0 }
    })
    await handleRecorderHook({
      provider: 'codex',
      event: 'PreToolUse',
      workspace: root,
      env,
      ancestryFromPid: fake.childPid,
      payload: {
        session_id: sessionId,
        turn_id: 'turn-long',
        tool_name: 'Bash',
        tool_use_id: 'slow-tool',
        tool_input: { command: 'cargo test' },
        timestamp: t1
      }
    })

    await new Promise(resolve => setTimeout(resolve, 750))
    await expect(recoverRecorder(root, env)).resolves.toEqual({ recovered: 0, pending: 0, expired: 0 })
    expect(await listRecords(dataRoot)).toEqual([])
    const openPath = recorderOpenPath(recorderSessionRoot(dataRoot, 'codex', sessionId))
    expect((await readJson<RecorderOpenTurnState>(openPath))?.generation).toBe(1)

    const t2 = new Date().toISOString()
    const t3 = new Date(Date.now() + 100).toISOString()
    await handleRecorderHook({
      provider: 'codex',
      event: 'PostToolUse',
      workspace: root,
      env,
      ancestryFromPid: fake.childPid,
      payload: {
        session_id: sessionId,
        turn_id: 'turn-long',
        tool_name: 'Bash',
        tool_use_id: 'slow-tool',
        tool_response: { exit_code: 0 },
        timestamp: t2
      }
    })
    await handleRecorderHook({
      provider: 'codex',
      event: 'Stop',
      workspace: root,
      env,
      ancestryFromPid: fake.childPid,
      payload: { session_id: sessionId, turn_id: 'turn-long', timestamp: t3 }
    })

    const records = await listRecords(dataRoot)
    expect(records).toHaveLength(1)
    expect(records[0]?.status).toBe('completed')
    expect(records[0]?.generation).toBe(1)
    expect(records[0]?.tools.value?.some(tool => tool.name === 'Bash')).toBe(true)
    await fake.killHost()
  }, 30_000)

  it('auto-seals when the recorded host PID is reused by another process with a different start token', async () => {
    const { root, dataRoot } = await createWorkspace()
    const transcriptPath = join(root, 'rollout.jsonl')
    const startedAt = new Date(Date.now() - 40 * MINUTE).toISOString()
    await writeFile(transcriptPath, `${[
      { timestamp: startedAt, type: 'session_meta', payload: { id: 'pid-reused', cwd: root } },
      { timestamp: startedAt, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-reused' } },
      { timestamp: startedAt, type: 'event_msg', payload: { type: 'user_message', message: 'check pid reuse' } }
    ].map(row => JSON.stringify(row)).join('\n')}\n`)
    const context: SessionCaptureContext = {
      protocol: 'codelens.session-capture.v1',
      captureId: 'capture-reused',
      sessionId: 'pid-reused',
      cwd: root,
      host: 'codex',
      transcriptPath,
      openedAt: startedAt,
      source: 'fixture',
      task: null
    }
    await startSessionCapture({
      workspace: root,
      provider: 'codex',
      sessionId: 'pid-reused',
      dataDir: dataRoot,
      context,
      payload: { session_id: 'pid-reused', transcript_path: transcriptPath, timestamp: startedAt },
      cli: {},
      hostChain: [{ pid: process.pid, token: 'Mon Jan 01 00:00:00 2001' }]
    })
    const openPath = recorderOpenPath(recorderSessionRoot(dataRoot, 'codex', 'pid-reused'))
    expect((await readJson<RecorderOpenTurnState>(openPath))?.hostSource).toBe('explicit')
    await backdateSession(root, 'codex', 'pid-reused', 35, transcriptPath)

    await expect(recoverRecorder(root)).resolves.toEqual({ recovered: 1, pending: 0, expired: 1 })
    const [record] = await listRecords(dataRoot)
    expect(record?.status).toBe('interrupted')
    expect(record?.termination?.value?.reason).toBe('expired')
    expect(record?.termination?.value?.cause).toBe('host_exited')
    expect(record?.termination?.omissionReason).not.toContain('test quiet threshold override')
    expect(validateAgentTurnRecord(record!).ok).toBe(true)
  }, 30_000)

  it('does not auto-seal turns without a host chain or legacy turns missing hostSource', async () => {
    const { root, dataRoot } = await createWorkspace()
    const noHostSession = 'no-host-session'
    const legacySession = 'legacy-host-session'
    const startedAt = new Date(Date.now() - 40 * MINUTE).toISOString()

    await handleRecorderHook({
      provider: 'qoder',
      event: 'UserPromptSubmit',
      workspace: root,
      payload: { session_id: noHostSession, prompt: 'no host recorded', timestamp: startedAt }
    })
    await backdateSession(root, 'qoder', noHostSession, 35)

    await handleRecorderHook({
      provider: 'qoder',
      event: 'UserPromptSubmit',
      workspace: root,
      payload: { session_id: legacySession, prompt: 'legacy chain only', timestamp: startedAt }
    })
    const legacyOpenPath = recorderOpenPath(recorderSessionRoot(dataRoot, 'qoder', legacySession))
    const legacyOpen = await readJson<RecorderOpenTurnState>(legacyOpenPath)
    await writeFile(legacyOpenPath, JSON.stringify({ ...legacyOpen, host: [{ pid: DEAD_PID }] }))
    await backdateSession(root, 'qoder', legacySession, 35)

    await expect(recoverRecorder(root)).resolves.toEqual({ recovered: 0, pending: 0, expired: 0 })
    expect(await listRecords(dataRoot)).toEqual([])

    await expect(recoverRecorder(root, process.env, undefined, undefined, { expireOpen: true, expireSessions: [legacySession] }))
      .resolves.toEqual({ recovered: 1, pending: 0, expired: 1 })
    const [record] = await listRecords(dataRoot)
    expect(record?.sessionId).toBe(legacySession)
    expect(record?.termination?.value?.reason).toBe('expired')
    expect(record?.termination?.value?.cause).toBeUndefined()
    expect(await readJson<RecorderOpenTurnState>(recorderOpenPath(recorderSessionRoot(dataRoot, 'qoder', noHostSession)))).not.toBeNull()
  }, 30_000)

  it('auto-seals turns whose hostChain arrived on a direct inbox UserPromptSubmit entry (CodeLens path)', async () => {
    const { root, dataRoot } = await createWorkspace()
    const transcriptPath = join(root, 'rollout.jsonl')
    const t0 = Date.now() - 45 * MINUTE
    const turn1At = new Date(t0).toISOString()
    const turn1End = new Date(t0 + 1_000).toISOString()
    await writeFile(transcriptPath, `${[
      { timestamp: turn1At, type: 'session_meta', payload: { id: 'codelens-inbox', cwd: root } },
      { timestamp: turn1At, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
      { timestamp: turn1At, type: 'event_msg', payload: { type: 'user_message', message: 'first turn' } },
      { timestamp: turn1End, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'done' } }
    ].map(row => JSON.stringify(row)).join('\n')}\n`)
    const context: SessionCaptureContext = {
      protocol: 'codelens.session-capture.v1',
      captureId: 'capture-inbox',
      sessionId: 'codelens-inbox',
      cwd: root,
      host: 'codex',
      transcriptPath,
      openedAt: turn1At,
      source: 'codelens',
      task: null
    }
    const started = await startSessionCapture({
      workspace: root,
      provider: 'codex',
      sessionId: 'codelens-inbox',
      dataDir: dataRoot,
      context,
      payload: { session_id: 'codelens-inbox', transcript_path: transcriptPath, timestamp: turn1At },
      cli: {}
    })
    const inbox = started.transport.inbox as CaptureInboxContract

    await writeExternalInboxEntry(inbox, {
      schemaVersion: 1,
      kind: 'hook',
      provider: 'codex',
      sessionId: 'codelens-inbox',
      event: 'Stop',
      payload: { session_id: 'codelens-inbox', turn_id: 'turn-1', transcript_path: transcriptPath, timestamp: turn1End },
      uploadEnvironment: {},
      captureMode: true,
      arrivedAt: turn1End
    }, 1)
    await recoverRecorder(root)
    expect(await listRecords(dataRoot)).toHaveLength(1)

    const fake = await spawnFakeCodexHost(root)
    const turn2At = new Date(Date.now() - 40 * MINUTE).toISOString()
    await writeExternalInboxEntry(inbox, {
      schemaVersion: 1,
      kind: 'hook',
      provider: 'codex',
      sessionId: 'codelens-inbox',
      event: 'UserPromptSubmit',
      payload: {
        session_id: 'codelens-inbox',
        turn_id: 'turn-2',
        prompt: 'inbox hostChain turn',
        transcript_path: transcriptPath,
        timestamp: turn2At
      },
      uploadEnvironment: {},
      captureMode: true,
      hostChain: [{ pid: fake.host.pid! }],
      arrivedAt: turn2At
    }, 2)
    await recoverRecorder(root)

    const openPath = recorderOpenPath(recorderSessionRoot(dataRoot, 'codex', 'codelens-inbox'))
    const opened = await readJson<RecorderOpenTurnState>(openPath)
    expect(opened?.host).toEqual([{ pid: fake.host.pid! }])
    expect(opened?.hostSource).toBe('explicit')

    await backdateSession(root, 'codex', 'codelens-inbox', 35, transcriptPath)
    await expect(recoverRecorder(root)).resolves.toEqual({ recovered: 0, pending: 0, expired: 0 })

    await fake.killHost()
    await expect(recoverRecorder(root)).resolves.toEqual({ recovered: 1, pending: 0, expired: 1 })
    const records = await listRecords(dataRoot)
    const turn2 = records.find(item => item.generation === 2)
    expect(turn2?.status).toBe('interrupted')
    expect(turn2?.termination?.value?.reason).toBe('expired')
    expect(turn2?.termination?.value?.cause).toBe('host_exited')
    expect(turn2?.completedAt).toBe(turn2At)
  }, 30_000)

  it('keeps the 30-minute threshold when both test env vars are set without the isolation marker file', async () => {
    const { root, dataRoot } = await createWorkspace()
    const testEnv: NodeJS.ProcessEnv = {
      ...process.env,
      [TEST_AUTO_SEAL_MODE_ENV]: '1',
      [TEST_AUTO_SEAL_QUIET_MS_ENV]: '500'
    }

    await expect(resolveAutoSealQuietThreshold(dataRoot, testEnv)).resolves.toEqual({
      quietMs: STALE_OPEN_TURN_QUIET_MS,
      testOverride: false
    })

    const target = join(root, 'dummy-target')
    await writeFile(target, 'not-a-direct-file\n')
    await symlink(target, join(dataRoot, TEST_AUTO_SEAL_MARKER))
    await expect(resolveAutoSealQuietThreshold(dataRoot, testEnv)).resolves.toEqual({
      quietMs: STALE_OPEN_TURN_QUIET_MS,
      testOverride: false
    })
    await rm(join(dataRoot, TEST_AUTO_SEAL_MARKER))

    await handleRecorderHook({
      provider: 'codex',
      event: 'UserPromptSubmit',
      workspace: root,
      env: testEnv,
      hostChain: [{ pid: DEAD_PID }],
      payload: {
        session_id: 'guard-session',
        turn_id: 'turn-guard',
        prompt: 'must stay 30m without marker',
        timestamp: new Date(Date.now() - 2_000).toISOString()
      }
    })
    await new Promise(resolve => setTimeout(resolve, 750))
    await expect(recoverRecorder(root, testEnv)).resolves.toEqual({ recovered: 0, pending: 0, expired: 0 })
    expect(await listRecords(dataRoot)).toEqual([])
  }, 30_000)

  it('preserves unknown-host, pending-background-task, and finished-reply protections', async () => {
    const { root, dataRoot } = await createWorkspace()
    const startedAt = new Date(Date.now() - 40 * MINUTE).toISOString()

    await handleRecorderHook({
      provider: 'codex',
      event: 'UserPromptSubmit',
      workspace: root,
      hostChain: [{ pid: DEAD_PID }],
      payload: { session_id: 'unknown-host-session', turn_id: 'turn-u', prompt: 'unknown host', timestamp: startedAt }
    })
    await backdateSession(root, 'codex', 'unknown-host-session', 35)
    const unknownSpy = vi.spyOn(hostProcess, 'hostProcessState').mockResolvedValue('unknown')
    await expect(recoverRecorder(root)).resolves.toEqual({ recovered: 0, pending: 0, expired: 0 })
    unknownSpy.mockRestore()

    const bgTranscript = join(root, 'qoder-bg.jsonl')
    await writeFile(bgTranscript, `${[
      JSON.stringify({
        type: 'user',
        timestamp: new Date(Date.now() - 39 * MINUTE).toISOString(),
        promptId: 'p-bg',
        requestSetId: 'req-bg',
        message: { role: 'user', content: 'start background job' }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(Date.now() - 38 * MINUTE).toISOString(),
        promptId: 'p-bg',
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'bg-tool-1', name: 'Bash', input: { command: 'sleep 999', run_in_background: true } }]
        }
      }),
      JSON.stringify({
        type: 'user',
        timestamp: new Date(Date.now() - 37 * MINUTE).toISOString(),
        promptId: 'p-bg',
        toolUseResult: { kind: 'async_launched', taskId: 'bg-task-1' },
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'bg-tool-1', content: 'Command running in background with ID: bg-task-1' }]
        }
      })
    ].join('\n')}\n`)
    await handleRecorderHook({
      provider: 'qoder',
      event: 'UserPromptSubmit',
      workspace: root,
      hostChain: [{ pid: DEAD_PID }],
      payload: {
        session_id: 'bg-task-session',
        request_set_id: 'req-bg',
        prompt: 'start background job',
        transcript_path: bgTranscript,
        timestamp: startedAt
      }
    })
    await backdateSession(root, 'qoder', 'bg-task-session', 35, bgTranscript)

    const finishedTranscript = join(root, 'qoder-finished.jsonl')
    await writeFile(finishedTranscript, `${[
      JSON.stringify({
        type: 'user',
        timestamp: new Date(Date.now() - 39 * MINUTE).toISOString(),
        promptId: 'p-fin',
        requestSetId: 'req-fin',
        message: { role: 'user', content: 'say hello' }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(Date.now() - 38 * MINUTE).toISOString(),
        promptId: 'p-fin',
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'hello' }] }
      })
    ].join('\n')}\n`)
    await handleRecorderHook({
      provider: 'qoder',
      event: 'UserPromptSubmit',
      workspace: root,
      hostChain: [{ pid: DEAD_PID }],
      payload: {
        session_id: 'finished-reply-session',
        request_set_id: 'req-fin',
        prompt: 'say hello',
        transcript_path: finishedTranscript,
        timestamp: startedAt
      }
    })
    await backdateSession(root, 'qoder', 'finished-reply-session', 35, finishedTranscript)

    await recoverRecorder(root)
    const records = await listRecords(dataRoot)
    expect(records.find(item => item.sessionId === 'bg-task-session')).toBeUndefined()
    const finished = records.find(item => item.sessionId === 'finished-reply-session')
    expect(finished?.status).toBe('completed')
    expect(finished?.termination?.value?.reason).toBe('expired')
    expect(finished?.termination?.value?.cause).toBeUndefined()
  }, 30_000)

  it('keeps auto-sealed records valid under 0.2.93 termination rules and handles opaque future reasons on read while blocking them on write', async () => {
    const { root, dataRoot } = await createWorkspace()
    const deliveredLog = join(root, 'compat-delivered.jsonl')
    const hookScript = join(root, 'compat-hook.mjs')
    await writeFile(hookScript, [
      `#!${process.execPath}`,
      "import { appendFileSync, readFileSync } from 'node:fs'",
      "const payload = readFileSync(0, 'utf8').trim()",
      `appendFileSync(${JSON.stringify(deliveredLog)}, payload + '\\n')`
    ].join('\n'))
    await chmod(hookScript, 0o755)
    const hookEnv: NodeJS.ProcessEnv = {
      ...process.env,
      SCRY_RECORDER_COMMIT_HOOK: hookScript,
      SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT: 'compat-hook-v1'
    }

    const startedAt = new Date(Date.now() - 40 * MINUTE).toISOString()
    await handleRecorderHook({
      provider: 'codex',
      event: 'UserPromptSubmit',
      workspace: root,
      env: hookEnv,
      hostChain: [{ pid: DEAD_PID }],
      payload: { session_id: 'compat-session', turn_id: 'turn-compat', prompt: 'compat check', timestamp: startedAt }
    })
    await backdateSession(root, 'codex', 'compat-session', 35)
    await expect(recoverRecorder(root, hookEnv)).resolves.toEqual({ recovered: 1, pending: 0, expired: 1 })

    const [sealed] = await listRecords(dataRoot)
    expect(sealed?.termination?.value).toMatchObject({ reason: 'expired', cause: 'host_exited' })

    const isTurnTermination0293 = (value: unknown): boolean => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false
      const raw = value as Record<string, unknown>
      return ['provider_terminal', 'session_end', 'run_ended', 'superseded_by_next_turn', 'expired'].includes(String(raw.reason)) &&
        ['provider_transcript', 'provider_terminal_event', 'recorder_observed_terminal', 'last_observed_activity', 'turn_start'].includes(String(raw.completedAtSource)) &&
        (raw.observedAt === undefined || (typeof raw.observedAt === 'string' && Number.isFinite(Date.parse(raw.observedAt))))
    }
    expect(isTurnTermination0293(sealed?.termination?.value)).toBe(true)

    const futureRecord = structuredClone(sealed!)
    futureRecord.sequence = 2
    futureRecord.recordId = 'b'.repeat(32)
    futureRecord.termination = {
      ...futureRecord.termination!,
      value: {
        ...futureRecord.termination!.value!,
        reason: 'future_reason_v2',
        cause: 'future_cause_v2'
      }
    }
    const { sequence: _ignored, ...futureDraft } = futureRecord
    await expect(commitRecord(dataRoot, futureDraft)).rejects.toThrow(
      'refusing to commit a record with termination values this version must not write: reason:future_reason_v2, cause:future_cause_v2'
    )

    const futureFilename = `${String(futureRecord.sequence).padStart(20, '0')}-${futureRecord.recordId}.json`
    await writeFile(join(dataRoot, 'records', futureFilename), `${JSON.stringify(futureRecord)}\n`)

    const listed = await listRecords(dataRoot)
    expect(listed).toHaveLength(2)
    expect(listed[1]?.termination?.value).toMatchObject({ reason: 'future_reason_v2', cause: 'future_cause_v2' })

    const exported = await exportRecords(dataRoot, { after: 0, limit: 10 })
    expect(exported.records).toHaveLength(2)
    expect(exported.records[1]?.termination?.value).toMatchObject({ reason: 'future_reason_v2', cause: 'future_cause_v2' })

    await drainCommitNotifications(dataRoot, hookEnv)
    const delivered = (await readFile(deliveredLog, 'utf8')).split('\n').filter(Boolean)
    expect(delivered.some(line => line.includes(sealed!.recordId))).toBe(true)
    expect(delivered.some(line => line.includes(futureRecord.recordId))).toBe(true)
  }, 30_000)
})
