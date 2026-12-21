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
}

export type RunDwsResult =
  | { ok: true; value: unknown; stdout: string }
  | { ok: false; error: DingTalkError }

const MAX_STDOUT_BYTES = 8 * 1024 * 1024

export async function resolveDwsBinary(configured?: string): Promise<string | null> {
  const candidates: string[] = []
  if (configured) candidates.push(configured)
  if (process.env.DWS_BINARY) candidates.push(process.env.DWS_BINARY)
  for (const dir of (process.env.PATH ?? '').split(':')) {
    if (dir) candidates.push(join(dir, 'dws'))
  }
  candidates.push(join(homedir(), '.local', 'bin', 'dws'), '/opt/homebrew/bin/dws', '/usr/local/bin/dws')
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
  return /AUTHORIZED|CHANNEL_REQUIRED|channel_not_allowed|enterprise_not_authorized|unauthenticated|token/i.test(combined)
}

/** Turn a dws error object (or a failed command) into the typed error the UI shows. */
export function classifyDwsError(payload: unknown, fallback = 'dws 命令执行失败'): DingTalkError {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>
    const error = record.error && typeof record.error === 'object' ? record.error as Record<string, unknown> : undefined
    const serverCode = error && typeof error.server_error_code === 'string' ? error.server_error_code : undefined
    const message = error ? errorMessage(error) : errorMessage(payload)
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

export function runDws(options: RunDwsOptions): Promise<RunDwsResult> {
  const { binary, args, channel, timeoutMs = 30_000 } = options
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(binary, args, {
        env: { ...process.env, ...(channel ? { DWS_CHANNEL: channel } : {}) },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false
      })
    } catch (error) {
      resolve({ ok: false, error: { code: 'dws_missing', message: error instanceof Error ? error.message : '无法启动 dws' } })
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

    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGTERM')
      const force = setTimeout(() => {
        if (!settled) child.kill('SIGKILL')
      }, 2_000)
      force.unref?.()
    }, timeoutMs)

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
      if (stdout.length > MAX_STDOUT_BYTES) {
        tooLarge = true
        child.kill('SIGTERM')
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024)
    })
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        finish({ ok: false, error: { code: 'dws_missing', message: '未找到 dws 可执行文件' } })
        return
      }
      finish({ ok: false, error: { code: 'command_failed', message: error.message } })
    })
    child.on('close', (code) => {
      if (timedOut) {
        finish({ ok: false, error: { code: 'timeout', message: 'dws 命令超时' } })
        return
      }
      if (tooLarge) {
        finish({ ok: false, error: { code: 'invalid_output', message: 'dws 返回内容过大' } })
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
        finish({ ok: false, error: { code: 'invalid_output', message: `dws 输出不是合法 JSON: ${(stdout || stderr).trim().slice(0, 200)}` } })
        return
      }
      finish({ ok: true, value: parsed, stdout })
    })
  })
}
