import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { RecorderDaemonStopRequested, listenRecorderDaemon } from './daemon'
import { ownerPath, pathExists } from './daemon-owner'
import { requestDaemonStop, stopRequestPath, STOP_REQUEST_LAUNCHED_AT_ENV } from './daemon-stop-request'
import { writeJsonAtomic } from './io'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  delete process.env[STOP_REQUEST_LAUNCHED_AT_ENV]
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function workspaceFixture(): Promise<{ root: string; socketPath: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'scry-launched-at-')))
  const socketPath = `${root}/recorder.sock`
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1, enabled: true, workspaceId: 'launched-at', capture: { diff: false }
  }))
  cleanups.push(async () => {
    await rm(socketPath, { force: true })
    await rm(ownerPath(socketPath), { force: true })
    await rm(stopRequestPath(socketPath), { force: true })
    await rm(root, { recursive: true, force: true })
  })
  return { root, socketPath }
}

it('consumes the launch hint, drops it from the environment, and still honours a request it makes current', async () => {
  const { root, socketPath } = await workspaceFixture()
  const requestedAt = Date.now()
  await requestDaemonStop(socketPath, null)
  process.env[STOP_REQUEST_LAUNCHED_AT_ENV] = String(requestedAt - 100)
  const env = { ...process.env, SCRY_RECORDER_SOCKET: socketPath }

  await expect(listenRecorderDaemon({ workspace: root, env })).rejects.toBeInstanceOf(RecorderDaemonStopRequested)

  expect(process.env[STOP_REQUEST_LAUNCHED_AT_ENV]).toBeUndefined()
  expect(env[STOP_REQUEST_LAUNCHED_AT_ENV]).toBeUndefined()
  expect(await pathExists(ownerPath(socketPath))).toBe(false)
})

it('treats a request older than the process as stale and keeps serving', async () => {
  const { root, socketPath } = await workspaceFixture()
  const processStartedAt = Date.now() - process.uptime() * 1000
  await writeJsonAtomic(stopRequestPath(socketPath), {
    schemaVersion: 1, pid: null, requestedAt: Math.floor(processStartedAt - 5_000)
  }, { sync: false })
  const env = { ...process.env, SCRY_RECORDER_SOCKET: socketPath }

  const daemon = await listenRecorderDaemon({ workspace: root, env })
  expect(await pathExists(ownerPath(socketPath))).toBe(true)
  expect(await pathExists(stopRequestPath(socketPath))).toBe(false)
  await daemon.close()
  await daemon.closed
})
