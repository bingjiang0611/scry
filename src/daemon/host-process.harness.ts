import 'reflect-metadata'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { webcrypto } from 'node:crypto'
import { cryptoProvider } from '@peculiar/x509'
import { createDaemonHostProcess, type DaemonHostProcessOptions } from './host-process'
import { MemoryOutputStore, call, enrollLocal, tempDir } from './host-process.fixtures'
import { createRecentFoldersStore } from '../main/app-store'
import { generateDesktopDeviceIdentity } from '../main/remote/desktop-transport'
import type { DesktopLaneEndpoint } from '../main/remote/desktop-lane'

cryptoProvider.set(webcrypto as unknown as Parameters<typeof cryptoProvider.set>[0])


export interface TestDaemon {
  root: string
  userDataDir: string
  workspace: string
  device: Awaited<ReturnType<typeof enrollLocal>>
  output: MemoryOutputStore
  host: Awaited<ReturnType<typeof createDaemonHostProcess>>
  endpoint: DesktopLaneEndpoint
  localOp(op: string, method: string, args: unknown[], absent?: number[]): Promise<Record<string, any>>
  request(request: Record<string, unknown>): Promise<Record<string, any>>
  dispose(): Promise<void>
}

export async function pairTestOwner(daemon: TestDaemon) {
  const { service } = daemon.host
  await service.beginDesktopPairing()
  const status = service.desktopStatus()
  if (!status.enabled) throw new Error('desktop listener did not enable')
  const device = await generateDesktopDeviceIdentity()
  const { pairingId, secret } = await service.authority.begin()
  await service.authority.prove({ pairingId, secret, csrPEM: device.csrPEM, deviceLabel: 'Project peer' }, device.publicKeySHA256)
  const grant = await service.authority.confirmLocal(pairingId, device.publicKeySHA256)
  return (frame: Record<string, unknown>) =>
    call(status.runPort, service.caCertificatePEM, grant.certificatePEM, device.keyPEM, frame)
}

const ENV = { SCRY_REMOTE_RELAY_ENABLED: '0', SCRY_REMOTE_LAN: '0', SCRY_ELECTRON_SMOKE_PROVIDER: '1', ELECTRON_ENABLE_LOGGING: '1' }
const DEBUG_PORT = '--remote-debugging-port=0'

export async function startTestDaemon(options: Pick<DaemonHostProcessOptions, 'terminal' | 'log' | 'orchestrationBeforeCommitHook' | 'orchestrationPauseBackfill' | 'fleet'> & {
  root?: string
  device?: TestDaemon['device']
} = {}): Promise<TestDaemon> {
  const { root: previous, device: enrolled, ...hostOptions } = options
  const root = previous ?? tempDir()
  const userDataDir = join(root, 'userData')
  mkdirSync(join(root, 'workspace'), { recursive: true, mode: 0o700 })
  const workspace = realpathSync(join(root, 'workspace'))
  createRecentFoldersStore(userDataDir).push(workspace)
  const saved = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]))
  Object.assign(process.env, ENV)
  process.argv.push(DEBUG_PORT)
  const restore = (): void => {
    const index = process.argv.indexOf(DEBUG_PORT)
    if (index >= 0) process.argv.splice(index, 1)
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const output = new MemoryOutputStore()
  let host: TestDaemon['host']
  try {
    host = await createDaemonHostProcess({
      userDataDir,
      daemonStateDirectory: join(userDataDir, 'daemon'),
      appPath: process.cwd(),
      resourcesPath: join(process.cwd(), 'resources'),
      appVersion: 'test',
      isPackaged: false,
      createOutputStore: () => output,
      log: () => undefined,
      ...hostOptions
    })
  } catch (error) {
    restore()
    throw error
  }
  const device = enrolled ?? await enrollLocal(host.service)
  const request = (body: Record<string, unknown>) =>
    call(host.channel.socketPath, host.service.caCertificatePEM, device.certPEM, device.keyPEM, body)
  let disposed = false
  return {
    root, userDataDir, workspace, device, output, host, request,
    endpoint: { path: host.channel.socketPath, caPEM: host.service.caCertificatePEM, ...device },
    localOp: (op, method, args, absent) => request({ op, method, args, ...(absent ? { absent } : {}) }),
    async dispose() {
      if (disposed) return
      disposed = true
      try { await host.dispose() } finally { restore() }
    }
  }
}
