import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { stopRecorderDaemon } from './daemon'
import { ownerPath, processAlive } from './daemon-owner'
import { writeJson } from './daemon-transport'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function socketDir(): Promise<{ dir: string; workspace: string; socketPath: string; env: NodeJS.ProcessEnv }> {
  const dir = await mkdtemp(join(tmpdir(), 'scry-stop-'))
  cleanups.push(async () => rm(dir, { recursive: true, force: true }))
  const workspace = join(dir, 'workspace')
  const socketPath = join(dir, 'recorder.sock')
  return { dir, workspace, socketPath, env: { SCRY_RECORDER_SOCKET: socketPath } }
}

async function liveFlushingProcess(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {});setInterval(() => {}, 1_000)"], { stdio: 'ignore' })
  cleanups.push(async () => {
    if (!processAlive(child.pid)) return
    child.kill('SIGKILL')
    await new Promise((resolvePromise) => child.once('exit', resolvePromise))
  })
  await new Promise((resolvePromise) => child.once('spawn', resolvePromise))
  return child
}

async function ownerMarker(socketPath: string, pid: number): Promise<void> {
  await writeFile(ownerPath(socketPath), JSON.stringify({
    schemaVersion: 1, pid, instanceId: 'owner-1', state: 'running', createdAt: Date.now(), recorderVersion: '0.2.95', socketPath
  }))
}

async function stopAcceptingDaemon(socketPath: string, beforeAnswer?: () => Promise<void>): Promise<Server> {
  const server = createServer((request, response) => {
    void (async () => {
      if (request.url !== '/v1/stop') {
        writeJson(response, 404, { ok: false })
        return
      }
      await beforeAnswer?.()
      writeJson(response, 200, { ok: true })
    })()
  })
  cleanups.push(() => new Promise((resolvePromise) => server.close(() => resolvePromise(undefined))))
  await new Promise<void>((resolvePromise) => server.listen(socketPath, resolvePromise))
  return server
}

describe('recorder daemon stop outcome', () => {
  it('does not report the daemon stopped while the process it found is still running', async () => {
    const { workspace, socketPath, env } = await socketDir()
    const daemon = await liveFlushingProcess()
    await ownerMarker(socketPath, daemon.pid!)
    await stopAcceptingDaemon(socketPath, async () => {
      await unlink(ownerPath(socketPath)).catch(() => undefined)
    })

    const outcome = await stopRecorderDaemon(workspace, env, { drainWaitMs: 100, sigtermWaitMs: 100, sigkillWaitMs: 5_000 })

    expect(processAlive(daemon.pid)).toBe(false)
    expect(outcome).toBe('stopped')
  })

  it('reports unknown when the daemon answered a stop but no pid can be read', async () => {
    const { workspace, socketPath, env } = await socketDir()
    await stopAcceptingDaemon(socketPath)

    expect(await stopRecorderDaemon(workspace, env, { drainWaitMs: 100, sigtermWaitMs: 100, sigkillWaitMs: 100 }))
      .toBe('unknown')
  })

  it('reports not_running when nothing answers and no owner marker exists', async () => {
    const { workspace, env } = await socketDir()
    expect(await stopRecorderDaemon(workspace, env, { drainWaitMs: 100, sigtermWaitMs: 100, sigkillWaitMs: 100 }))
      .toBe('not_running')
  })

  it('reports not_running when the recorded process is already gone', async () => {
    const { workspace, socketPath, env } = await socketDir()
    const gone = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
    const pid = gone.pid!
    cleanups.push(() => gone.kill('SIGKILL'))
    await new Promise((resolvePromise) => gone.once('exit', resolvePromise))
    await ownerMarker(socketPath, pid)

    expect(await stopRecorderDaemon(workspace, env, { drainWaitMs: 100, sigtermWaitMs: 100, sigkillWaitMs: 100 }))
      .toBe('not_running')
  })
})