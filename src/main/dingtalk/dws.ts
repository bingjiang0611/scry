import { spawn } from 'node:child_process'
import { access, constants } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DingTalkError } from '../../shared/dingtalk'

export interface RunDwsOptions {
  binary: string
  args: string[]
  channel?: string
  timeoutMs?: number
  /** Some commands (download-media) print progress logs instead of JSON on success. */
  acceptNonJson?: boolean
}

export type RunDwsResult =
  | { ok: true; value: unknown; stdout: string }
  | { ok: false; error: DingTalkError }

export interface RunDwsViaCodexOptions extends RunDwsOptions {
  codexBinary: string
}

const MAX_STDOUT_BYTES = 8 * 1024 * 1024

/** Run dws as a child of the Codex CLI so enterprise hosts (ESA) can attest the call. */
export const CODEX_SANDBOX_ARGS = ['sandbox', '-c', 'sandbox_mode="danger-full-access"']

async function resolveBinary(configured: string | undefined, envKey: string, name: string): Promise<string | null> {
  const candidates: string[] = []
  if (configured) candidates.push(configured)
  const env = process.env[envKey]
  if (env) candidates.push(env)
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (dir) candidates.push(join(dir, name))
  }
  const home = homedir()
  candidates.push(join(home, '.local', 'bin', name), `/opt/homebrew/bin/${name}`, `/usr/local/bin/${name}`)
  for (const candidate of new Set(candidates)) {
    try {
      await access(candidate, constants.X_OK)
      return candidate
    } catch {
      // Try the next location.
    }
  }
  return null
}

export function resolveDwsBinary(configured?: string): Promise<string | null> {
  return resolveBinary(configured, 'DWS_BINARY', 'dws')
}

export function resolveCodexBinary(configured?: string): Promise<string | null> {
  return resolveBinary(configured, 'CODEX_BINARY', 'codex')
}

function errorMessage(value: unknown): string {
  if (typeof value === 'string') return value
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const message = typeof record.message === 'string' ? record.message : undefined
    const code = typeof record.server_error_code === 'string' ? record.server_error_code : undefined
    if (code && message) return `${code}: ${message}`
    if (message) return message
    if (code) return code
  }
  return 'dws 返回了错误'
}

function isAuthFailure(code: string | undefined, message: string): boolean {
  const combined = `${code ?? ''} ${message}`
  return /AUTHORIZED|CHANNEL_REQUIRED|channel_not_allowed|unauthenticated|unauthorized|invalid_token|token_expired|token_invalid|missing_token/i.test(combined)
}

/** Turn a dws error object (or a failed command) into the typed error the UI shows. */
export function classifyDwsError(payload: unknown, fallback = 'dws 命令执行失败'): DingTalkError {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    const error = record.error && typeof record.error === 'object' ? record.error as Record<string, unknown> : undefined
    const serverCode = error && typeof error.server_error_code === 'string' ? error.server_error_code : undefined
    const message = error ? errorMessage(error) : errorMessage(payload)
    if (/ENTERPRISE_NOT_AUTHORIZED/i.test(`${serverCode ?? ''} ${message}`)) {
      return { code: 'enterprise_unauthorized', message }
    }
    return { code: isAuthFailure(serverCode, message) ? 'unauthenticated' : 'command_failed', message }
  }
  return { code: 'command_failed', message: fallback }
}

function parseJson(text: string): unknown | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    // Some commands print a JSON document after log lines; use the first balanced object.
    const start = trimmed.indexOf('{')
    if (start < 0) return undefined
    try {
      return JSON.parse(trimmed.slice(start))
    } catch {
      return undefined
    }
  }
}

interface SpawnOptions {
  command: string
  args: string[]
  channel?: string
  timeoutMs: number
  missingError: DingTalkError
  acceptNonJson?: boolean
}

function spawnDwsCommand(options: SpawnOptions): Promise<RunDwsResult> {
  const { command, args, channel, timeoutMs, missingError, acceptNonJson } = options
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(command, args, {
        env: { ...process.env, ...(channel ? { DWS_CHANNEL: channel } : {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false
      })
    } catch (error) {
      resolve({ ok: false, error: { ...missingError, message: error instanceof Error ? error.message : missingError.message } })
      return
    }

    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    let tooLarge = false
    const finish = (result: RunDwsResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    const killWithGrace = (): void => {
      child.kill('SIGTERM')
      const force = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // Child already exited.
        }
      }, 2_000)
      force.unref?.()
    }

    const timer = setTimeout(() => {
      timedOut = true
      killWithGrace()
    }, timeoutMs)

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    let stdoutBytes = 0
    child.stdout?.on('data', (chunk: string) => {
      if (tooLarge) return
      stdoutBytes += Buffer.byteLength(chunk, 'utf8')
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        tooLarge = true
        stdout = ''
        child.stdout?.removeAllListeners('data')
        child.stdout?.resume()
        killWithGrace()
        return
      }
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024)
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        finish({ ok: false, error: missingError })
        return
      }
      finish({ ok: false, error: { code: 'command_failed', message: error.message } })
    })
    child.on('close', (code) => {
      if (tooLarge) {
        finish({ ok: false, error: { code: 'invalid_output', message: 'dws 返回内容过大' } })
        return
      }
      if (timedOut) {
        finish({ ok: false, error: { code: 'timeout', message: 'dws 命令超时' } })
        return
      }
      const parsed = parseJson(stdout)
      if (parsed !== undefined && parsed !== null && typeof parsed === 'object' && 'error' in parsed) {
        finish({ ok: false, error: classifyDwsError(parsed) })
        return
      }
      if (code !== 0) {
        const detail = (stderr || stdout).trim().slice(0, 500)
        const parsedError = parseJson(stderr)
        finish({ ok: false, error: classifyDwsError(parsedError, detail ? `dws 退出码 ${code}: ${detail}` : `dws 退出码 ${code}`) })
        return
      }
      if (parsed === undefined) {
        if (acceptNonJson) {
          finish({ ok: true, value: undefined, stdout })
          return
        }
        finish({ ok: false, error: { code: 'invalid_output', message: `dws 输出不是合法 JSON: ${(stdout || stderr).trim().slice(0, 200)}` } })
        return
      }
      finish({ ok: true, value: parsed, stdout })
    })
  })
}

export function runDws(options: RunDwsOptions): Promise<RunDwsResult> {
  return spawnDwsCommand({
    command: options.binary,
    args: options.args,
    ...(options.channel ? { channel: options.channel } : {}),
    timeoutMs: options.timeoutMs ?? 30_000,
    missingError: { code: 'dws_missing', message: '未找到 dws 可执行文件' },
    ...(options.acceptNonJson ? { acceptNonJson: true } : {})
  })
}

export function runDwsViaCodex(options: RunDwsViaCodexOptions): Promise<RunDwsResult> {
  return spawnDwsCommand({
    command: options.codexBinary,
    args: [...CODEX_SANDBOX_ARGS, options.binary, ...options.args],
    ...(options.channel ? { channel: options.channel } : {}),
    timeoutMs: options.timeoutMs ?? 30_000,
    missingError: { code: 'enterprise_unauthorized', message: '未找到 Codex CLI，无法通过受信任宿主调用 dws' },
    ...(options.acceptNonJson ? { acceptNonJson: true } : {})
  })
}
