import { realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const EXIT_OK = 0
export const EXIT_ERROR = 1
export const EXIT_NOT_FOUND = 2
export const EXIT_ENV_NOT_READY = 3
export const EXIT_GUARDRAIL = 4
export const EXIT_CONFLICT = 5
export const EXIT_AWAITING_INPUT = 6
export const EXIT_UNKNOWN_TIMEOUT = 8

/** @typedef {{ code: string, exitCode?: number, retryable?: boolean, hint?: string, details?: unknown }} ErrorOptions */
export class DevCliError extends Error {
  /** @param {string} message @param {ErrorOptions} options */
  constructor(message, { code, exitCode = EXIT_ERROR, retryable = false, hint, details }) {
    super(message)
    this.name = 'DevCliError'
    this.code = code
    this.exitCode = exitCode
    this.retryable = retryable
    this.hint = hint ?? null
    this.details = details ?? null
  }
}

export function resolveRepoRoot() {
  return resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), '../..')
}

/** @param {string} path @param {string} [callerCwd] */
export function resolveCallerPath(path, callerCwd = process.env.SCRY_DEV_CALLER_CWD || process.cwd()) {
  return resolve(callerCwd, path)
}

/** @typedef {{ repoRoot?: string, buildId?: string, elapsedMs?: number, deviations?: unknown[], warnings?: unknown[], [key: string]: unknown }} EnvelopeMeta */
/** @typedef {{ command: string, steps?: unknown[], meta?: EnvelopeMeta }} EnvelopeInput */

/** @template T @param {EnvelopeInput & { data?: T }} input */
export function okEnvelope({ command, data, steps = [], meta = {} }) {
  return { ok: /** @type {const} */ (true), command, steps, data: data ?? null, meta: { deviations: [], warnings: [], ...meta } }
}

/** @param {EnvelopeInput & { error: unknown }} input */
export function errorEnvelope({ command, error, steps = [], meta = {} }) {
  const problem = error instanceof DevCliError ? error : new DevCliError(
    error instanceof Error ? error.message : String(error), { code: 'unexpected_error' }
  )
  const { code, message, exitCode, retryable, hint, details } = problem
  return { ok: /** @type {const} */ (false), command, steps, error: { code, message, exitCode, retryable, hint, details },
    meta: { deviations: [], warnings: [], ...meta } }
}

/** @param {ReturnType<typeof okEnvelope> | ReturnType<typeof errorEnvelope>} envelope @param {{ json?: boolean }} [options] */
export function writeOutput(envelope, { json = false } = {}) {
  if (json) process.stdout.write(`${JSON.stringify(envelope)}\n`)
  else if ('error' in envelope) {
    const { code, message, hint } = envelope.error
    process.stderr.write(`${envelope.command}: ${message} (${code})\n${hint ? `Hint: ${hint}\n` : ''}`)
  } else if (typeof envelope.data === 'string') process.stdout.write(`${envelope.data.trimEnd()}\n`)
  else process.stdout.write(`${JSON.stringify(envelope.data, null, 2)}\n`)
}

/** @param {'started'|'event'|'warning'|'result'|'error'} type @param {unknown} payload */
export function writeStreamFrame(type, payload) {
  if (!['started', 'event', 'warning', 'result', 'error'].includes(type)) throw new TypeError(`Unknown stream frame: ${type}`)
  process.stdout.write(`${JSON.stringify({ type, payload: payload ?? null })}\n`)
}
