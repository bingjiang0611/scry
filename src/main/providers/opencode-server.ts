import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import type { OpencodeClient } from '@opencode-ai/sdk/v2'
import { Agent as UndiciAgent, type Dispatcher } from 'undici'
import { runtimeCliEnv } from '../claude-locate'
import type { OpenCodeProjectPluginAuthorization } from '../opencode-plugin-trust'
import type { AuthorizedMcpExecution } from './types'
import {
  assertOpenCodeProjectProjection,
  isolatedOpenCodeAuthContent,
  isolatedOpenCodeChildEnv,
  openCodeMcpAuthFile,
  openCodeMcpAuthSeed,
  openCodeSessionCache,
  openCodeSessionDatabase,
  openCodeSessionInstallDir,
  openCodeSessionNpmEnv,
  persistOpenCodeMcpAuth,
  persistPrivateOpenCodeMcpAuth,
  pluginSecurityError,
  readOpenCodeProjectProjection,
  writeOpenCodeLaunchConfig,
  type OpenCodeMcpAuthSeedOptions,
  type OpenCodeProjectProjection
} from './opencode-server-config'
import {
  createOpenCodeServerClient,
  freePort,
  OPEN_CODE_LONG_REQUEST_TIMEOUTS,
  openCodeServerAuthorization,
  waitForOpenCodeHealth
} from './opencode-server-http'

export {
  sanitizeOpenCodeAuth,
  openCodeMcpAuthFile,
  openCodeMcpCredentialKey,
  persistPrivateOpenCodeMcpAuth,
  type OpenCodeMcpAuthSeedOptions,
  openCodeMcpAuthSeed,
  persistOpenCodeMcpAuth,
  isolatedOpenCodeChildEnv,
  openCodeSessionCache,
  openCodeSessionInstallDir,
  openCodeSessionNpmEnv,
  openCodeSessionDatabase,
  openCodeMcpConfig,
  openCodeMcpConfigV2,
  type OpenCodeProjectProjection,
  OpenCodeProjectPluginSecurityError,
  type OpenCodeHookTraceRecord,
  readOpenCodeProjectProjection,
  assertOpenCodeProjectProjection,
  writeOpenCodePluginSnapshots,
  openCodeSafeConfig,
  openCodeHookObserverSource,
  openCodeHookTraceCursor,
  readOpenCodeHookTrace
} from './opencode-server-config'
export {
  OPEN_CODE_LONG_REQUEST_TIMEOUTS,
  createOpenCodeFetch,
  openCodeServerAuthorization
} from './opencode-server-http'

export interface OpenCodeServerState {
  cwd: string
  mcpFingerprint: string
  projectFingerprint?: string
  projectContentFingerprint?: string
  projectPluginFingerprint?: string
  hookTracePath?: string
  url: string
  pid?: number
  client: OpencodeClient
}

export interface OpenCodeServerExitDiagnostic {
  at: number
  code: number | null
  signal: NodeJS.Signals | null
  expected: boolean
}

export interface OpenCodeServerDiagnostic {
  running: boolean
  pid?: number
  lastExit?: OpenCodeServerExitDiagnostic
}

export function sanitizeOpenCodeServerLog(value: string): string {
  return value
    .replace(/\u001b\[[0-9;]*m/g, '')
    .replace(/\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(
      /\b((?:[A-Z0-9]+_)*(?:API[_-]?KEY|TOKEN|PASSWORD|SECRET|AUTHORIZATION|COOKIE))["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1=[redacted]'
    )
    .slice(-2_000)
}

export async function openCodeCliVersion(executable: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    const child = spawn(executable, ['--version'], {
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: tmpdir() },
      stdio: ['ignore', 'pipe', 'ignore']
    })
    let out = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve(undefined)
    }, 5000)
    child.stdout?.on('data', (chunk) => { out += String(chunk) })
    child.once('error', () => {
      clearTimeout(timer)
      resolve(undefined)
    })
    child.once('exit', () => {
      clearTimeout(timer)
      resolve(out.trim().match(/\d+\.\d+\.\d+[0-9A-Za-z.+-]*/)?.[0])
    })
  })
}

export class OpenCodeServerManager {
  private active: (OpenCodeServerState & {
    process: ChildProcessWithoutNullStreams
    dispatcher: Dispatcher
    mcpAuthFile: string
  }) | null = null
  private starting: Promise<OpenCodeServerState> | null = null
  private pendingChild: ChildProcessWithoutNullStreams | null = null
  private pendingDispatcher: Dispatcher | null = null
  private startGeneration = 0
  private hookConfigDir: string | null = null
  private lastExit: OpenCodeServerExitDiagnostic | undefined
  private readonly expectedStops = new WeakSet<ChildProcessWithoutNullStreams>()
  private readonly ownedChildren = new Set<ChildProcessWithoutNullStreams>()
  private readonly stops = new Map<ChildProcessWithoutNullStreams, Promise<void>>()
  private closing: Promise<void> | null = null

  constructor(
    private readonly executable: () => string | undefined,
    private readonly privateMcpAuthDirectory?: string,
    private readonly mcpAuthSeedOptions: OpenCodeMcpAuthSeedOptions = {},
    private readonly sessionStateRoot?: string
  ) {}

  get state(): OpenCodeServerState | null {
    return this.active
  }

  get diagnostic(): OpenCodeServerDiagnostic {
    return {
      running: this.active?.process.exitCode === null,
      pid: this.active?.pid,
      lastExit: this.lastExit
    }
  }

  async ensure(
    cwd: string,
    mcpExecution?: AuthorizedMcpExecution,
    pluginTrust?: OpenCodeProjectPluginAuthorization
  ): Promise<OpenCodeServerState> {
    const requestedGeneration = this.startGeneration
    const projection = await readOpenCodeProjectProjection(cwd)
    if (requestedGeneration !== this.startGeneration) throw new Error('OpenCode server 启动已取消')
    if (pluginTrust && (
      pluginTrust.cwd !== projection.cwd || pluginTrust.fingerprint !== projection.pluginFingerprint
    )) throw pluginSecurityError('OpenCode 项目 plugin 授权已失效，拒绝启动')
    const pluginFingerprint = pluginTrust?.fingerprint ?? 'none'
    const mcpFingerprint = mcpExecution?.fingerprint ?? 'none'
    if (
      this.active?.cwd === projection.cwd
      && this.active.mcpFingerprint === mcpFingerprint
      && this.active.projectFingerprint === projection.fingerprint
      && this.active.projectContentFingerprint === projection.contentFingerprint
      && this.active.projectPluginFingerprint === pluginFingerprint
      && this.active.process.exitCode === null
      && !this.expectedStops.has(this.active.process)
    ) return this.active
    if (this.starting) {
      const starting = await this.starting
      if (requestedGeneration !== this.startGeneration) throw new Error('OpenCode server 启动已取消')
      if (
        starting.cwd === projection.cwd
        && starting.mcpFingerprint === mcpFingerprint
        && starting.projectFingerprint === projection.fingerprint
        && starting.projectContentFingerprint === projection.contentFingerprint
        && starting.projectPluginFingerprint === pluginFingerprint
      ) return starting
    }
    const closing = this.drain()
    const generation = this.startGeneration
    const starting = closing.then(() => {
      if (generation !== this.startGeneration) throw new Error('OpenCode server 启动已取消')
      return this.start(projection, generation, mcpExecution, pluginTrust)
    })
    this.starting = starting
    try {
      return await starting
    } finally {
      if (this.starting === starting) this.starting = null
    }
  }

  async persistMcpAuth(target: AuthorizedMcpExecution['targets'][number], cwd: string): Promise<void> {
    const active = this.active
    const root = this.hookConfigDir
    if (!active || !root) throw new Error('OpenCode server 当前未运行，无法保存 MCP OAuth 凭据')
    const source = join(root, 'data', 'opencode', 'mcp-auth.json')
    if (this.privateMcpAuthDirectory) {
      await persistPrivateOpenCodeMcpAuth(source, this.privateMcpAuthDirectory, cwd, target)
      return
    }
    await persistOpenCodeMcpAuth(source, active.mcpAuthFile, target.name)
  }

  private async start(
    projection: OpenCodeProjectProjection,
    generation: number,
    mcpExecution?: AuthorizedMcpExecution,
    pluginTrust?: OpenCodeProjectPluginAuthorization
  ): Promise<OpenCodeServerState> {
    const cwd = projection.cwd
    await assertOpenCodeProjectProjection(projection)
    const executable = this.executable()
    if (!executable) throw new Error('OpenCode executable 未找到')
    if (process.platform === 'darwin') {
      const managedPreferences = [
        `/Library/Managed Preferences/${userInfo().username}/ai.opencode.managed.plist`,
        '/Library/Managed Preferences/ai.opencode.managed.plist'
      ]
      const configured = managedPreferences.find(existsSync)
      if (configured) throw new Error(`OpenCode managed config 无法安全隔离：${configured}`)
    }
    const port = await freePort()
    const cliVersion = await openCodeCliVersion(executable)
    const configApiVersion: 'v1' | 'v2' = Number(cliVersion?.split('.')[0]) >= 2 ? 'v2' : 'v1'
    const sourceEnv = runtimeCliEnv(undefined, { providerId: 'opencode' })
    const providerMcpAuthFile = openCodeMcpAuthFile(sourceEnv)
    const mcpAuthFile = providerMcpAuthFile
    const mcpAuthSeed = await openCodeMcpAuthSeed(
      providerMcpAuthFile,
      this.privateMcpAuthDirectory,
      mcpExecution,
      this.mcpAuthSeedOptions
    )
    const isolatedAuthContent = await isolatedOpenCodeAuthContent(sourceEnv)
    const sessionDatabasePath = this.sessionStateRoot
      ? await openCodeSessionDatabase(this.sessionStateRoot, cwd)
      : undefined
    const sessionCacheRoot = this.sessionStateRoot
      ? await openCodeSessionCache(this.sessionStateRoot)
      : undefined
    const sessionInstallDir = this.sessionStateRoot
      ? await openCodeSessionInstallDir(this.sessionStateRoot)
      : undefined
    const sessionNpmEnv = this.sessionStateRoot && sessionInstallDir
      ? await openCodeSessionNpmEnv(this.sessionStateRoot, sessionInstallDir, cliVersion)
      : undefined
    if (generation !== this.startGeneration) throw new Error('OpenCode server 启动已取消')
    this.hookConfigDir = await mkdtemp(join(tmpdir(), 'scry-opencode-'))
    let isolatedConfigPath: string
    let isolatedConfigDir: string
    let hookTracePath: string
    try {
      ({ isolatedConfigPath, isolatedConfigDir, hookTracePath } = await writeOpenCodeLaunchConfig(
        this.hookConfigDir, projection, configApiVersion, mcpAuthSeed, mcpExecution, pluginTrust
      ))
      if (generation !== this.startGeneration) throw new Error('OpenCode server 启动已取消')
    } catch (error) {
      const dir = this.hookConfigDir
      this.hookConfigDir = null
      if (dir) await rm(dir, { recursive: true, force: true })
      throw error
    }
    const serverPassword = randomBytes(32).toString('base64url')
    const authorization = openCodeServerAuthorization(serverPassword)
    const child = spawn(executable, ['serve', '--hostname=127.0.0.1', `--port=${port}`], {
      cwd,
      env: isolatedOpenCodeChildEnv(
        sourceEnv,
        this.hookConfigDir,
        isolatedConfigPath,
        isolatedConfigDir,
        isolatedAuthContent,
        serverPassword,
        sessionDatabasePath,
        cwd,
        sessionCacheRoot,
        sessionInstallDir,
        sessionNpmEnv
      ),
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.pendingChild = child
    this.ownedChildren.add(child)
    let output = ''
    const inspect = (chunk: Buffer | string): void => {
      output = (output + String(chunk)).slice(-12_000)
    }
    child.stdout.on('data', inspect)
    child.stderr.on('data', inspect)
    let dispatcher: Dispatcher | undefined
    let spawnError: Error | undefined
    child.once('error', (error) => {
      spawnError = error
      if (child.pid === undefined) this.ownedChildren.delete(child)
    })
    child.once('exit', (code, signal) => {
      this.ownedChildren.delete(child)
      this.lastExit = {
        at: Date.now(),
        code,
        signal,
        expected: this.expectedStops.has(child)
      }
      if (this.active?.process === child) this.active = null
      if (this.pendingChild === child) this.pendingChild = null
      dispatcher?.destroy()
    })
    const url = `http://127.0.0.1:${port}`
    let apiVersion: 'v1' | 'v2'
    try {
      apiVersion = await waitForOpenCodeHealth(url, authorization, child, () => spawnError)
      await assertOpenCodeProjectProjection(projection)
      if (generation !== this.startGeneration || this.pendingChild !== child) {
        throw new Error('OpenCode server 启动已取消')
      }
    } catch (error) {
      await this.stopChild(child)
      const dir = this.hookConfigDir
      this.hookConfigDir = null
      if (dir) await rm(dir, { recursive: true, force: true })
      const detail = sanitizeOpenCodeServerLog(output).trim()
      throw new Error(`${error instanceof Error ? error.message : String(error)}${detail ? `：${detail}` : ''}`, {
        cause: error instanceof Error ? error : undefined
      })
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      const exit = child.exitCode ?? child.signalCode ?? 'unknown'
      const dir = this.hookConfigDir
      this.hookConfigDir = null
      if (dir) await rm(dir, { recursive: true, force: true })
      throw new Error(
        `OpenCode server exited before readiness commit (${exit}): ${sanitizeOpenCodeServerLog(output).trim()}`
      )
    }
    try {
      dispatcher = new UndiciAgent(OPEN_CODE_LONG_REQUEST_TIMEOUTS)
      this.pendingDispatcher = dispatcher
      const state = {
        cwd,
        mcpFingerprint: mcpExecution?.fingerprint ?? 'none',
        projectFingerprint: projection.fingerprint,
        projectContentFingerprint: projection.contentFingerprint,
        projectPluginFingerprint: pluginTrust?.fingerprint ?? 'none',
        hookTracePath,
        url,
        pid: child.pid,
        process: child,
        dispatcher,
        mcpAuthFile,
        client: createOpenCodeServerClient(apiVersion, url, cwd, authorization, dispatcher)
      }
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `OpenCode server exited during readiness commit (${child.exitCode ?? child.signalCode ?? 'unknown'})`
        )
      }
      this.lastExit = undefined
      this.active = state
      this.pendingChild = null
      this.pendingDispatcher = null
      return state
    } catch (error) {
      await this.stopChild(child)
      if (this.active?.process === child) this.active = null
      if (this.pendingChild === child) this.pendingChild = null
      if (this.pendingDispatcher === dispatcher) this.pendingDispatcher = null
      dispatcher?.destroy()
      const dir = this.hookConfigDir
      this.hookConfigDir = null
      if (dir) await rm(dir, { recursive: true, force: true })
      throw error
    }
  }

  private stopChild(child: ChildProcessWithoutNullStreams): Promise<void> {
    const pending = this.stops.get(child)
    if (pending) return pending
    if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    this.expectedStops.add(child)
    const stopping = new Promise<void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout>
      const exited = (): void => {
        clearTimeout(timer)
        resolve()
      }
      child.once('exit', exited)
      // ChildProcess retains the owned OS handle. Never rediscover or signal by executable name.
      child.kill('SIGTERM')
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        timer = setTimeout(() => {
          child.removeListener('exit', exited)
          reject(new Error(`OpenCode server exit unconfirmed (pid ${child.pid})`))
        }, 1_000)
      }, 1_000)
    }).finally(() => { this.stops.delete(child) })
    this.stops.set(child, stopping)
    return stopping
  }

  forceClose(): void {
    this.startGeneration += 1
    // Graceful close retains these handles until observed exit, so escalation still owns them.
    for (const child of this.ownedChildren) {
      this.expectedStops.add(child)
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    }
  }

  close(): Promise<void> {
    this.startGeneration += 1
    return this.drain()
  }

  private drain(): Promise<void> {
    if (this.closing) return this.closing
    const starting = this.starting
    this.active?.dispatcher.destroy()
    this.pendingDispatcher?.destroy()
    this.pendingDispatcher = null
    this.active = null
    const closing = (async () => {
      await Promise.all([...this.ownedChildren].map((child) => this.stopChild(child)))
      // A launch cancelled during filesystem setup must finish unwinding before removing config.
      await starting?.catch(() => undefined)
      if (this.ownedChildren.size > 0) throw new Error('OpenCode server exit unconfirmed')
      this.pendingChild = null
      const dir = this.hookConfigDir
      this.hookConfigDir = null
      if (dir) await rm(dir, { recursive: true, force: true })
    })()
    this.closing = closing
    void closing.finally(() => { if (this.closing === closing) this.closing = null }).catch(() => undefined)
    return closing
  }
}
