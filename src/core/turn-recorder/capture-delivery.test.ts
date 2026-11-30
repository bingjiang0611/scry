import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { listenRecorderDaemon } from './daemon'
import { HOOK_EVENT_PATH, RECORDER_VERSION_HEADER, daemonRequest } from './daemon-transport'
import { startSessionCapture } from './session-capture'
import { type SessionCaptureContext } from './session-capture-contract'
import { encodeHookEnvironment } from './commit-environment'
import { handleRecorderHook } from './recorder'
import { RECORDER_VERSION, commitNotificationStatus, drainCommitNotifications, listRecords, stableHash } from './store'

const roots: string[] = []
let cli: string

beforeAll(async () => {
  cli = join(await mkdtemp(join(tmpdir(), 'scry-capture-cli-')), 'scry.mjs')
  await build({ entryPoints: ['src/cli/scry.ts'], bundle: true, platform: 'node', format: 'esm', outfile: cli,
    logLevel: 'error', external: ['better-sqlite3', 'node-pty'] })
}, 60_000)

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'scry-capture-delivery-'))
  roots.push(root)
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({ schemaVersion: 1, enabled: true,
    workspaceId: `capture-${roots.length}`, capture: { diff: false } }))
  return root
}

async function callbackHook(root: string): Promise<{ hook: string; lines: () => Promise<number[]> }> {
  const hook = join(root, 'callback.sh')
  const capture = join(root, 'notifications.jsonl')
  await writeFile(hook, `#!/bin/sh\ncat >> ${JSON.stringify(capture)}\n`)
  await chmod(hook, 0o700)
  return {
    hook,
    lines: async () => {
      const text = await readFile(capture, 'utf8').catch(() => '')
      return text.trim() === '' ? [] : text.trim().split('\n').map((line) => (JSON.parse(line) as { sequence: number }).sequence)
    }
  }
}

function hookEnv(root: string, hook: string, fingerprint: string): NodeJS.ProcessEnv {
  return { ...process.env, HOME: root, SCRY_AUTO_UPDATE: '0', SCRY_RECORDER_TRANSPORT: 'direct',
    SCRY_RECORDER_SOCKET: join(root, 'recorder.sock'), SCRY_GRANT_DIR: join(root, 'grants'),
    SCRY_RECORDER_COMMIT_HOOK: hook, SCRY_RECORDER_COMMIT_HOOK_FINGERPRINT: fingerprint }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('timed out waiting for the capture delivery')
}

function captureContext(root: string, transcriptPath: string): SessionCaptureContext {
  return { protocol: 'codelens.session-capture.v1', captureId: 'capture-daemon', sessionId: 'sess-1',
    cwd: root, host: 'codex', transcriptPath, openedAt: '2026-07-19T12:00:01.000Z', source: 'manual', task: null }
}

async function claim(root: string, env: NodeJS.ProcessEnv, transcriptPath: string): Promise<void> {
  const started = await startSessionCapture({
    workspace: root,
    provider: 'codex',
    sessionId: 'sess-1',
    dataDir: join(root, '.scry'),
    context: captureContext(root, transcriptPath),
    payload: { session_id: 'sess-1', hook_event_name: 'PreToolUse', tool_name: 'Bash',
      tool_input: { command: 'codelens scry capture start' }, transcript_path: transcriptPath,
      timestamp: '2026-07-19T12:00:01.000Z' },
    cli: {},
    env
  })
  expect(started.status).toBe('started')
}

async function transcript(root: string): Promise<string> {
  const path = join(root, 'rollout.jsonl')
  await writeFile(path, `${[
    { timestamp: '2026-07-19T10:00:00.000Z', type: 'session_meta', payload: { id: 'sess-1', cwd: root } },
    { timestamp: '2026-07-19T12:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { timestamp: '2026-07-19T12:00:00.010Z', type: 'event_msg', payload: { type: 'user_message', message: 'capture this turn' } }
  ].map((line) => JSON.stringify(line)).join('\n')}\n`)
  return path
}

async function stopCapture(socketPath: string, env: NodeJS.ProcessEnv, transcriptPath: string): Promise<void> {
  const response = await daemonRequest(socketPath, {
    method: 'POST',
    path: HOOK_EVENT_PATH,
    timeoutMs: 10_000,
    headers: { 'x-scry-protocol': '2', [RECORDER_VERSION_HEADER]: RECORDER_VERSION, 'x-scry-capture-mode': 'session',
      'x-scry-provider': 'codex', 'x-scry-event': 'Stop', 'content-type': 'application/octet-stream' },
    body: encodeHookEnvironment(env, { session_id: 'sess-1', hook_event_name: 'Stop', transcript_path: transcriptPath,
      timestamp: '2026-07-19T12:00:05.000Z' })
  })
  expect(response.statusCode, JSON.stringify(response.body)).toBe(200)
}

async function completeTurn(root: string, sessionId: string, env?: NodeJS.ProcessEnv): Promise<void> {
  const scope = env ? { env, deferDelivery: true } : {}
  await handleRecorderHook({ provider: 'claude', event: 'UserPromptSubmit', workspace: root, ...scope,
    payload: { session_id: sessionId, prompt: 'fixture', timestamp: '2026-07-19T12:00:00.000Z' } })
  await handleRecorderHook({ provider: 'claude', event: 'Stop', workspace: root, ...scope,
    payload: { session_id: sessionId, timestamp: '2026-07-19T12:00:01.000Z' } })
}

async function spawnHook(root: string, env: NodeJS.ProcessEnv, sessionId: string, event: string): Promise<void> {
  const child = spawn(process.execPath, [cli, 'recorder', 'hook', '--provider', 'claude', '--event', event,
    '--workspace', root, '--stdin', '--quiet'], { env, stdio: ['pipe', 'ignore', 'pipe'] })
  const stderr: Buffer[] = []
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
  child.stdin.end(JSON.stringify({ session_id: sessionId, prompt: 'from the cli', timestamp: '2026-07-19T12:00:00.000Z' }))
  const code = await new Promise<number | null>((resolve) => child.on('close', resolve))
  expect(code, Buffer.concat(stderr).toString()).toBe(0)
}

async function ackedThrough(root: string, env: NodeJS.ProcessEnv): Promise<number | null> {
  return commitNotificationStatus(join(root, '.scry'), env).then((status) => status.ackedThrough).catch(() => null)
}

async function checkpoints(dataRoot: string): Promise<string[]> {
  const files = await readdir(join(dataRoot, 'notifications', 'commit-hooks')).catch(() => [] as string[])
  return files.filter((name) => name.endsWith('.json'))
}

describe('capture endpoint delivery baseline', () => {
  it('delivers the first record of a brand new captured workspace', async () => {
    const root = await workspace()
    const callback = await callbackHook(root)
    const env = hookEnv(root, callback.hook, 'codelens-v1')
    const transcriptPath = await transcript(root)
    await claim(root, env, transcriptPath)
    const daemon = await listenRecorderDaemon({ workspace: root, env, idleMs: 2_000 })
    try {
      await stopCapture(daemon.socketPath, env, transcriptPath)
      await waitFor(async () => await ackedThrough(root, env) === 1)
      expect(await callback.lines()).toEqual([1])
      await expect(commitNotificationStatus(join(root, '.scry'), env)).resolves.toMatchObject({ ackedThrough: 1, notifyBacklog: 0 })
    } finally {
      await daemon.close()
    }
  }, 60_000)

  it('delivers only the new record when the captured workspace already has history', async () => {
    const root = await workspace()
    await completeTurn(root, 'history-1')
    await completeTurn(root, 'history-2')
    const callback = await callbackHook(root)
    const env = hookEnv(root, callback.hook, 'codelens-v1')
    const transcriptPath = await transcript(root)
    await claim(root, env, transcriptPath)
    const daemon = await listenRecorderDaemon({ workspace: root, env, idleMs: 2_000 })
    try {
      await stopCapture(daemon.socketPath, env, transcriptPath)
      await waitFor(async () => await ackedThrough(root, env) === 3)
      expect(await callback.lines()).toEqual([3])
      await expect(commitNotificationStatus(join(root, '.scry'), env)).resolves.toMatchObject({ ackedThrough: 3, notifyBacklog: 0 })
    } finally {
      await daemon.close()
    }
  }, 60_000)

  it('continues a changed callback fingerprint: no replay of the acked record, backlog delivered', async () => {
    const root = await workspace()
    const callback = await callbackHook(root)
    const first = hookEnv(root, callback.hook, 'codelens-v1')
    const second = hookEnv(root, callback.hook, 'codelens-v2')
    await completeTurn(root, 'before-1', first)
    await drainCommitNotifications(join(root, '.scry'), first)
    await completeTurn(root, 'before-2', first)
    expect(await callback.lines()).toEqual([1])

    const transcriptPath = await transcript(root)
    await claim(root, second, transcriptPath)
    const daemon = await listenRecorderDaemon({ workspace: root, env: second, idleMs: 2_000 })
    try {
      await stopCapture(daemon.socketPath, second, transcriptPath)
      await waitFor(async () => await ackedThrough(root, second) === 3)
      expect(await callback.lines()).toEqual([1, 2, 3])
      await expect(commitNotificationStatus(join(root, '.scry'), second)).resolves.toMatchObject({ ackedThrough: 3, notifyBacklog: 0 })
      await expect(commitNotificationStatus(join(root, '.scry'), first)).resolves.toMatchObject({ ackedThrough: 1 })
    } finally {
      await daemon.close()
    }
  }, 60_000)
})

describe('baseline sharing across processes', () => {
  it('keeps one baseline when a spawned CLI hook and the daemon commit the same workspace', async () => {
    const root = await workspace()
    const callback = await callbackHook(root)
    const env = hookEnv(root, callback.hook, 'codelens-v1')
    await spawnHook(root, env, 'cli-session', 'UserPromptSubmit')
    await spawnHook(root, env, 'cli-session', 'Stop')
    await waitFor(async () => (await callback.lines()).length === 1)
    expect(await callback.lines()).toEqual([1])

    const transcriptPath = await transcript(root)
    await claim(root, env, transcriptPath)
    const daemon = await listenRecorderDaemon({ workspace: root, env, idleMs: 2_000 })
    try {
      await stopCapture(daemon.socketPath, env, transcriptPath)
      await waitFor(async () => await ackedThrough(root, env) === 2)
      expect(await callback.lines()).toEqual([1, 2])
      expect(await checkpoints(join(root, '.scry'))).toEqual([`${stableHash('codelens-v1')}.json`])
      await expect(commitNotificationStatus(join(root, '.scry'), env)).resolves.toMatchObject({ ackedThrough: 2, notifyBacklog: 0 })
    } finally {
      await daemon.close()
    }
  }, 60_000)

  it('establishes a single baseline when two processes commit the first record at once', async () => {
    const root = await workspace()
    const callback = await callbackHook(root)
    const env = hookEnv(root, callback.hook, 'codelens-v1')
    await Promise.all([spawnHook(root, env, 'race-a', 'UserPromptSubmit'), spawnHook(root, env, 'race-b', 'UserPromptSubmit')])
    await Promise.all([spawnHook(root, env, 'race-a', 'Stop'), spawnHook(root, env, 'race-b', 'Stop')])

    await waitFor(async () => await ackedThrough(root, env) === 2)
    expect((await callback.lines()).sort()).toEqual([1, 2])
    expect(await listRecords(join(root, '.scry'))).toHaveLength(2)
    expect(await checkpoints(join(root, '.scry'))).toEqual([`${stableHash('codelens-v1')}.json`])
    await expect(commitNotificationStatus(join(root, '.scry'), env)).resolves.toMatchObject({ ackedThrough: 2, notifyBacklog: 0 })
  }, 60_000)
})