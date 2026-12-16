import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createDaemonExitRecorder } from './qoder-daemon-frames.fixture'

// macOS verifier, Qoder in both modes: every turn ended "Qoder CLI process exited with
// code 1" and nothing else. SDK 1.0.62 owns the CLI through a daemon, so Scry no longer
// spawns the child itself; the daemon's stderr is the only place the CLI says why it
// could not start. A real SDK and a real child process here: a fake `qodercli` daemon
// that says why on stderr and exits 1, in a temporary home and workspace.

const fake = vi.hoisted(() => ({ cli: '' }))
vi.mock('../claude-locate', () => ({
  resolveRuntimeCliBin: () => fake.cli,
  runtimeCliEnv: () => ({ PATH: process.env.PATH }),
  shellEnv: () => ({})
}))

import { createQoderAdapter } from './qoder'

const TOKEN = 'sk-ant-api03-scry-qoder-exit-not-a-real-key-0000000'
const NOISE = Array.from({ length: 200 }, (_, index) =>
  `qoder: early noise line ${index} ................................`)
const REASON = `qoder: refusing to start: config at ~/.qoder/settings.json is invalid (Authorization: Bearer ${TOKEN})`

let recorder: ReturnType<typeof createDaemonExitRecorder>
const saved = { HOME: process.env.HOME, SCRY_QODER_LOG_HOOKS: process.env.SCRY_QODER_LOG_HOOKS, SCRY_QODERCLI_PATH: process.env.SCRY_QODERCLI_PATH }

beforeEach(() => {
  recorder = createDaemonExitRecorder({ stderr: [...NOISE, REASON] })
  fake.cli = recorder.executable
  process.env.HOME = recorder.root
  process.env.SCRY_QODER_LOG_HOOKS = '0'
  delete process.env.SCRY_QODERCLI_PATH
})

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  recorder.cleanup()
})

it('reports the daemon CLI\'s own stderr, bounded and with secrets masked, when it exits 1', async () => {
  const run = createQoderAdapter(recorder.root).run({
    runId: 'qoder-exit-1', prompt: 'fixture only', cwd: recorder.root, attachments: [], emit: () => undefined
  })
  const error = await run.promise.then(() => undefined, (reason: unknown) => reason as Error)
  expect(error).toBeInstanceOf(Error)
  expect(error!.message).toContain('Qoder CLI daemon exited with code 1')
  expect(error!.message).toContain('refusing to start: config at ~/.qoder/settings.json is invalid')
  expect(error!.message).not.toContain(TOKEN)
  expect(error!.message).not.toContain('early noise line 0 ')
  expect(error!.message.length).toBeLessThan(4_600)
  // The SDK owns the daemon, so the launch itself must stay a bare `--sdk`.
  expect(recorder.argv()).toEqual(['--sdk'])
}, 20_000)
