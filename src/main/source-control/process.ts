import { spawn, type ChildProcess } from 'node:child_process'
import { homedir } from 'node:os'
import { shellEnv, resolveCommandOnPath, sanitizeProviderEnv } from '../claude-locate'

export function scMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  return message
    .replace(/(https?:\/\/)[^\s/@]+@/g, '$1[redacted]@')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+)\b/g, '[redacted]')
    .slice(0, 3000)
}

export const CANCELLED_BEFORE_START = '已取消；这一步没有执行'
export const CANCELLED_WHILE_RUNNING = '已取消；命令在运行中被中止，执行结果需要核查'

export class ScCommandError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly interrupted = false,
    readonly childClosed = false
  ) {
    super(message)
  }
}

/** No child means there is nothing to clean up. Unknown liveness forbids cleanup. */
export function failedGitChild(error: unknown): 'notStarted' | 'interrupted' | 'running' {
  if (!(error instanceof ScCommandError)) return 'running'
  if (error.interrupted && !error.childClosed && error.message === CANCELLED_BEFORE_START) return 'notStarted'
  return error.childClosed ? 'interrupted' : 'running'
}

export interface ScProcessRuntime {
  spawnProcess: typeof spawn
  signalProcess(child: ChildProcess, signal: NodeJS.Signals): void
  processGroupAlive(child: ChildProcess): boolean
}

interface ScProcessOptions {
  timeout?: number
  maxBytes?: number
  input?: string
  /** Only git update-ref --stdin -z. A rejected check aborts the prepared transaction. */
  beforeRefCommit?: () => Promise<void>
  /** Host-owned temporary index for checkout attribute validation; never renderer input. */
  gitIndexFile?: string
  /** A person's cancel. Stops only this registered child's own group, like a timeout. */
  signal?: AbortSignal
  /** Host-only stderr chunk observer for real Git progress streaming. */
  onStderrChunk?: (chunk: string) => void
  /** Host-only opt-in to report Git checkout progress immediately without the default 2s delay. */
  progressDelayZero?: boolean
}

const defaultRuntime: ScProcessRuntime = {
  spawnProcess: spawn,
  signalProcess: (child, signal) => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal)
      else child.kill(signal)
    } catch {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal)
    }
  },
  processGroupAlive: (child) => {
    if (process.platform === 'win32') return child.exitCode === null && child.signalCode === null
    if (!child.pid) return false
    try {
      process.kill(-child.pid, 0)
      return true
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH'
    }
  }
}

export class ScProcess {
  private readonly children = new Map<ChildProcess, (reason: string) => void>()
  private closed = false
  private readonly runtime: ScProcessRuntime

  constructor(
    private readonly environment: () => NodeJS.ProcessEnv = shellEnv,
    runtime: Partial<ScProcessRuntime> = {}
  ) {
    this.runtime = { ...defaultRuntime, ...runtime }
  }

  async run(
    command: 'git' | 'gh',
    args: string[],
    cwd: string,
    options: ScProcessOptions = {}
  ): Promise<string> {
    const output = await this.runBytes(command, args, cwd, options)
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(output)
    } catch {
      throw new Error('Git/CLI 输出不是有效 UTF-8；拒绝将损坏的路径或文本用于后续写入')
    }
  }

  /** Raw Git objects only. No paths, revision expressions, filters or replacement objects. */
  async readGitBlobs(cwd: string, ids: readonly string[]): Promise<Buffer> {
    if (!ids.length || ids.length > 256 || ids.some(id => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)))
      throw new Error('无效 Git 对象清单')
    return this.runBytes('git', [
      '--no-pager', '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
      'cat-file', '--batch'
    ], cwd, { input: ids.join('\n') + '\n', maxBytes: 32 * 1024 * 1024 + 96 * ids.length })
  }

  private async runBytes(
    command: 'git' | 'gh', args: string[], cwd: string, options: ScProcessOptions
  ): Promise<Buffer> {
    if (this.closed) throw new Error('源代码管理已关闭')
    if (options.signal?.aborted) throw new ScCommandError(CANCELLED_BEFORE_START, null, true)
    const inherited = this.environment()
    const env = sanitizeProviderEnv(
      Object.fromEntries(
        Object.entries(inherited).filter((entry): entry is [string, string] => entry[1] !== undefined)
      )
    )
    // The caller cannot inject a repository, executable, pager, auth token or config through GIT_*.
    for (const key of Object.keys(env)) {
      if (
        key.startsWith('GIT_') ||
        key.startsWith('GH_') ||
        key === 'GITHUB_TOKEN' ||
        key === 'GITHUB_ENTERPRISE_TOKEN' ||
        key === 'NODE_OPTIONS' ||
        key.startsWith('DYLD_') ||
        key.startsWith('LD_')
      )
        delete env[key]
    }
    Object.assign(env, {
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      GIT_NO_LAZY_FETCH: '1',
      GIT_PAGER: 'cat',
      PAGER: 'cat',
      LC_ALL: 'C',
      GH_PROMPT_DISABLED: '1',
      NO_COLOR: '1'
    })
    if (command === 'git' && options.gitIndexFile) env.GIT_INDEX_FILE = options.gitIndexFile
    if (command === 'git' && options.progressDelayZero) env.GIT_PROGRESS_DELAY = '0'
    // Preserve an explicit opt-out of machine configuration, but no injected config paths/values.
    if (inherited.GIT_CONFIG_NOSYSTEM === '1') env.GIT_CONFIG_NOSYSTEM = '1'
    const executable = resolveCommandOnPath(command, env.PATH ?? '')
    if (!executable) throw new Error(`${command} 未安装或不在可信 PATH；不会自动安装`)
    return new Promise((resolve, reject) => {
      const child = this.runtime.spawnProcess(executable, args, {
        cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe']
      })
      const stdout: Buffer[] = []
      let stdoutBytes = 0
      let stderr = Buffer.alloc(0)
      let interruption: string | undefined
      let spawnError: Error | undefined
      let forceTimer: NodeJS.Timeout | undefined
      let childClosed = false
      const leaderAlive = (): boolean => child.exitCode === null && child.signalCode === null
      // A reaped leader cannot prove ownership of a later PID or group: stop waiting on inherited
      // pipes instead of signalling a group this process no longer owns.
      const releaseStdio = (): void => {
        child.stdout.destroy()
        child.stderr.destroy()
        child.stdin.destroy()
      }
      const stop = (reason: string, graceful = false): void => {
        interruption ??= reason
        if (childClosed) return
        // Only the registered child's own process group; never a name-based process search.
        if (!leaderAlive()) {
          releaseStdio()
          return
        }
        this.runtime.signalProcess(child, graceful ? 'SIGTERM' : 'SIGKILL')
        if (graceful && !forceTimer) {
          forceTimer = setTimeout(() => {
            if (childClosed) return
            if (!leaderAlive()) releaseStdio()
            else if (this.runtime.processGroupAlive(child)) this.runtime.signalProcess(child, 'SIGKILL')
          }, 1_000)
        }
      }
      this.children.set(child, stop)
      const timer = setTimeout(() => stop('命令超时，执行结果需要核查', !!options.beforeRefCommit), options.timeout ?? 15_000)
      const onAbort = (): void => {
        clearTimeout(timer)
        stop(CANCELLED_WHILE_RUNNING, true)
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
      let transaction: 'waiting' | 'checking' | 'committing' = 'waiting'
      let transactionError: Error | undefined
      child.stdout.on('data', (chunk: Buffer) => {
        if (interruption) return
        stdoutBytes += chunk.length
        if (stdoutBytes > (options.maxBytes ?? 8 * 1024 * 1024))
          stop('命令输出超过上限，不能将部分数据视为完整结果')
        else {
          stdout.push(chunk)
          const check = options.beforeRefCommit
          if (check && transaction === 'waiting' && Buffer.concat(stdout).toString() === 'start: ok\nprepare: ok\n') {
            transaction = 'checking'
            void check().then(() => {
              if (interruption || childClosed) return
              transaction = 'committing'
              child.stdin.end('commit\0')
            }, error => {
              transactionError = new Error(scMessage(error))
              if (!childClosed) child.stdin.end('abort\0')
            })
          }
        }
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = Buffer.concat([stderr, chunk]).subarray(-16 * 1024)
        if (options.onStderrChunk) {
          try { options.onStderrChunk(chunk.toString('utf8')) } catch { /* observer failure must not disrupt child */ }
        }
      })
      child.on('error', (error) => {
        spawnError = error
      })
      child.on('close', (code) => {
        childClosed = true
        clearTimeout(timer)
        if (forceTimer) clearTimeout(forceTimer)
        options.signal?.removeEventListener('abort', onAbort)
        this.children.delete(child)
        if (spawnError) reject(spawnError)
        else if (transactionError) reject(transactionError)
        else if (interruption || code !== 0)
          reject(
            new ScCommandError(
              interruption ?? (scMessage(stderr.toString('utf8').trim()) || `${command} 退出码 ${code}`),
              code,
              Boolean(interruption),
              true
            )
          )
        else if (options.beforeRefCommit && (transaction !== 'committing' ||
          Buffer.concat(stdout).toString() !== 'start: ok\nprepare: ok\ncommit: ok\n'))
          reject(new Error('Git 未确认分支清理事务，请核查工作树'))
        else resolve(Buffer.concat(stdout, stdoutBytes))
      })
      child.stdin.on('error', () => {
        /* EPIPE is settled by the child's authoritative close result. */
      })
      if (options.beforeRefCommit) child.stdin.write(options.input ?? '')
      else child.stdin.end(options.input)
    })
  }

  credential(): Promise<string> {
    // Never run credential discovery inside the repository. Token never leaves main.
    return this.run('gh', ['auth', 'token', '--hostname', 'github.com'], homedir(), { maxBytes: 16_384 })
  }

  dispose(): void {
    this.closed = true
    for (const stop of this.children.values()) stop('应用正在退出，命令已中止；未确认的写入保留为 unknown')
  }
}
