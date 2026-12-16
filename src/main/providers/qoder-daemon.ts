import { startDaemon, type Daemon, type StartDaemonOptions } from '@qoder-ai/qoder-agent-sdk'
import { maskSecrets } from '../../shared/secret-mask'

const START_FAILURE_TAIL_CHARS = 2_048

/**
 * The one entry for a Qoder daemon startup failure. The SDK embeds the CLI's raw stderr
 * in the error message and hands back the original error with its stderr payload; neither
 * may reach a Provider reason. Keep the exit code and a bounded, masked tail only.
 */
export function qoderDaemonStartError(error: unknown): Error {
  const failure = error as { exitCode?: unknown; stderr?: unknown; message?: unknown } | null
  const exitCode = typeof failure?.exitCode === 'number' ? failure.exitCode : undefined
  const raw = typeof failure?.stderr === 'string' && failure.stderr.trim()
    ? failure.stderr
    : typeof failure?.message === 'string' ? failure.message : ''
  // A cut buffer starts mid-line, possibly mid-secret: start at the first complete line.
  const trimmed = raw.trim()
  const kept = raw.length > START_FAILURE_TAIL_CHARS ? trimmed.slice(trimmed.indexOf('\n') + 1) : trimmed
  const tail = (maskSecrets(kept) ?? '').slice(-START_FAILURE_TAIL_CHARS)
  const reason = exitCode === undefined
    ? 'Qoder CLI daemon 启动失败'
    : `Qoder CLI daemon exited with code ${exitCode}`
  const sanitized = new Error(tail ? `${reason}\nQoder CLI stderr (last ${tail.length} chars, secrets masked):\n${tail}` : reason)
  if (exitCode !== undefined) Object.assign(sanitized, { exitCode })
  return sanitized
}

/** Every production daemon start goes through here, so no SDK raw-stderr error escapes. */
export async function startQoderDaemon(options: StartDaemonOptions): Promise<Daemon> {
  try {
    return await startDaemon(options)
  } catch (error) {
    throw qoderDaemonStartError(error)
  }
}
