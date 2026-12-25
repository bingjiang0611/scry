import { spawn } from 'node:child_process'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT_DETERMINISTIC_STARTUP } from './startup-failure'
import { remoteNetworkEnv } from '../shared/remote-host-policy'
import type { DaemonLaunchedBy } from './daemon-config'

export interface DaemonExit {
  code: number | null
  signal: NodeJS.Signals | null
  pid?: number
  runtimeMs?: number
  reason?: string
  stopRequested?: boolean
}
export interface SupervisorOptions {
  directory: string
  launch(): Promise<DaemonExit>
  maxRestarts?: number
  baseDelayMs?: number
  maxDelayMs?: number
  stableRunMs?: number
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  stopSignal?: AbortSignal
  /** Bounded lifecycle evidence; never receives raw child stderr. */
  log?: (line: string) => void
}
export type SupervisorResult =
  | { status: 'stopped'; attempts: number }
  | { status: 'stop-timeout'; attempts: number }
  | { status: 'already-running'; attempts: number }
  | { status: 'failed'; attempts: number; reason: string }
  | { status: 'exhausted'; attempts: number }

const FAILURE_FILE = 'supervisor-failure.json'
const STOP_TIMEOUT_REASON = 'daemon_stop_timeout'
const REASON_LINE = /^(?:daemon|remote)_[a-z0-9_]+/
const MODE_REASON = /^(?:daemon_enrollment_secret_mode|daemon_socket_mode)_[0-7]{1,3}$/
const KNOWN_REASONS = new Set([
  'daemon_configuration_failed',
  'daemon_startup_blocked',
  'daemon_startup_failed',
  'daemon_stop_timeout',
  'daemon_paths_missing',
  'daemon_config_invalid_scry_daemon_launched_by',
  'daemon_config_invalid_scry_daemon_packaged',
  'daemon_config_version_conflict',
  'daemon_config_missing_scry_daemon_state_dir',
  'daemon_config_missing_scry_daemon_user_data_dir',
  'daemon_config_missing_scry_daemon_app_path',
  'daemon_config_missing_scry_daemon_resources_path',
  'daemon_config_missing_scry_daemon_app_version',
  'daemon_config_missing_scry_daemon_packaged',
  'daemon_lock_identity_unavailable',
  'daemon_userdata_owned',
  'daemon_enrollment_secret_corrupt',
  'daemon_socket_path_too_long',
  'daemon_capability_unavailable',
  'remote_lease_directory_not_private',
  'remote_lease_invalid_file',
  'remote_lease_incomplete',
  'remote_lease_invalid_owner',
  'remote_lease_identity_unverifiable',
  'remote_lease_owner_alive',
  'remote_lease_identity_changed',
  'remote_lease_identity_unavailable',
  'remote_host_service_disposed',
  'remote_lan_listener_not_listening'
])

type SupervisorExitOutcome = 'restart' | 'exhausted' | 'failed' | 'stopped' | 'stop-timeout' | 'already-running'

export const DAEMON_STOP_TIMEOUT_MS = 25_000

function safeReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined
  return KNOWN_REASONS.has(reason) || MODE_REASON.test(reason) ? reason : undefined
}

function reasonFromDiagnostic(diagnostic: string): string | undefined {
  for (const line of diagnostic.split('\n')) {
    const reason = safeReason(line.match(REASON_LINE)?.[0])
    if (reason) return reason
  }
  return undefined
}

function atomicJson(path: string, value: unknown): void {
  const temp = `${path}.tmp-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
  renameSync(temp, path)
}

export async function superviseDaemon(options: SupervisorOptions): Promise<SupervisorResult> {
  const maxRestarts = options.maxRestarts ?? 4
  const baseDelayMs = options.baseDelayMs ?? 500
  const maxDelayMs = options.maxDelayMs ?? 8_000
  const stableRunMs = options.stableRunMs ?? 60_000
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  mkdirSync(options.directory, { recursive: true, mode: 0o700 })

  let attempts = 0
  let restarts = 0
  let lastExit: DaemonExit = { code: null, signal: null }
  let lastReason: string | undefined
  const recordExit = (outcome: SupervisorExitOutcome, reason: string | undefined): void => {
    const line = `daemon.supervisor-exit code=${lastExit.code ?? 'null'} signal=${lastExit.signal ?? 'null'} runtimeMs=${lastExit.runtimeMs ?? 'unknown'} attempts=${attempts} pid=${lastExit.pid ?? 'null'} at=${now()} outcome=${outcome}${reason ? ` reason=${reason}` : ''}`
    try { options.log?.(line) } catch { return }
  }
  while (true) {
    if (options.stopSignal?.aborted) return { status: 'stopped', attempts }
    attempts += 1
    lastExit = await options.launch()
    const reason = safeReason(lastExit.reason)
    lastReason = reason
    if (lastExit.stopRequested) {
      const outcome = lastExit.reason === STOP_TIMEOUT_REASON ? 'stop-timeout' : 'stopped'
      recordExit(outcome, reason)
      return { status: outcome, attempts }
    }
    if (lastExit.code === 0) {
      recordExit('stopped', reason)
      return { status: 'stopped', attempts }
    }
    if (lastExit.code === 3) {
      recordExit('already-running', reason)
      return { status: 'already-running', attempts }
    }
    if (lastExit.code === 2) {
      const failureReason = reason ?? 'daemon_configuration_failed'
      recordExit('failed', failureReason)
      atomicJson(join(options.directory, FAILURE_FILE), { version: 1, failedAt: now(), attempts, lastExit: { code: lastExit.code, signal: lastExit.signal }, reason: failureReason })
      return { status: 'failed', attempts, reason: failureReason }
    }
    if (lastExit.code === EXIT_DETERMINISTIC_STARTUP) {
      const failureReason = reason ?? 'daemon_startup_blocked'
      recordExit('failed', failureReason)
      atomicJson(join(options.directory, FAILURE_FILE), { version: 1, failedAt: now(), attempts, lastExit: { code: lastExit.code, signal: lastExit.signal }, reason: failureReason })
      return { status: 'failed', attempts, reason: failureReason }
    }
    if ((lastExit.runtimeMs ?? 0) >= stableRunMs) restarts = 0
    if (restarts >= maxRestarts) {
      recordExit('exhausted', reason)
      break
    }
    recordExit('restart', reason)
    const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** restarts))
    restarts += 1
    await sleep(delay)
  }

  atomicJson(join(options.directory, FAILURE_FILE), {
    version: 1,
    failedAt: now(),
    attempts,
    lastExit: { code: lastExit.code, signal: lastExit.signal },
    ...(lastReason ? { reason: lastReason } : {})
  })
  return { status: 'exhausted', attempts }
}

const FORWARDED_ENV = [
  'HOME', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'LOGNAME', 'USER', 'SHELL', 'SSH_AUTH_SOCK',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_RUNTIME_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'NODE_USE_ENV_PROXY',
  'SCRY_REMOTE_HOST', 'SCRY_REMOTE_PERMISSION_MODE', 'SCRY_REMOTE_RELAY_ENABLED',
  'SCRY_REMOTE_RELAY_WS', 'SCRY_REMOTE_LAN', 'SCRY_REMOTE_LAN_PORT', 'SCRY_DISABLED_PROVIDERS',
  'SCRY_RUN_CONTROLS', 'SCRY_PROVIDER_MANIFEST_URL',
  'SCRY_DAEMON_SMOKE_PROVIDER',
  'SCRY_RUN_TIMING',
  'SCRY_PI_IDLE_MS',
  'PI_CODING_AGENT_DIR',
  'SCRY_ORCHESTRATION_FULLFSYNC',
  'SCRY_ORCHESTRATION_PENDING_TTL_MS',
  'SCRY_EXPERIMENTAL_HOST_CLI'
] as const

/**
 * Acceptance only: the smoke Provider fixture's own inputs (which fixture set, the files it
 * reads prompts from and records calls to, the native identity, the history reader). The
 * in-process App used to read them itself; since S3 the fixture runs in the daemon, so an
 * isolated test App hands them on. Forwarded only when the daemon's fixture was asked for
 * (`SCRY_DAEMON_SMOKE_PROVIDER=1`) by a test instance (`SCRY_TEST_APP=1`, the App's hop) or
 * by a supervisor whose environment this function built with the fixture handed on
 * (SMOKE_FIXTURE_HOP, the supervisor's hop). Every daemon environment carries
 * `SCRY_DAEMON_STATE_DIR`, so that is no proof of a fixture hop; only the marker is, and
 * only this function sets it. A normal launch never carries them.
 */
export const SMOKE_FIXTURE_ENV = [
  'SCRY_ELECTRON_SMOKE_CONVERSATIONS',
  'SCRY_ELECTRON_SMOKE_SIDE_CHAT',
  'SCRY_ELECTRON_SMOKE_INPUTS',
  'SCRY_ELECTRON_SMOKE_CALLS',
  'SCRY_ELECTRON_SMOKE_IDENTITY',
  'SCRY_ELECTRON_SMOKE_READER',
  'SCRY_ELECTRON_SMOKE_READS',
  // The concurrent-performance fixture's measurement inputs: its hook children load the
  // probe (`--require`) and log to the bench's file, and the managed hook needs the CLI
  // the bench built. Without them the daemon's hook children got `--require=undefined`.
  'SCRY_CONCURRENT_PROBE',
  'SCRY_CONCURRENT_LOG',
  'SCRY_CONCURRENT_ROLE',
  'SCRY_CLI_PATH'
] as const

export const SMOKE_FIXTURE_HOP = 'SCRY_DAEMON_SMOKE_FIXTURE_HOP'

export function smokeFixtureEnvironment(source: NodeJS.ProcessEnv, hop: 'app' | 'supervisor' = 'app'): NodeJS.ProcessEnv {
  if (source.SCRY_DAEMON_SMOKE_PROVIDER !== '1') return {}
  if (hop === 'app' ? source.SCRY_TEST_APP !== '1' : source[SMOKE_FIXTURE_HOP] !== '1') return {}
  const env: NodeJS.ProcessEnv = { [SMOKE_FIXTURE_HOP]: '1' }
  for (const key of SMOKE_FIXTURE_ENV) if (source[key] !== undefined) env[key] = source[key]
  return env
}

export function daemonLaunchEnvironment(input: {
  source?: NodeJS.ProcessEnv
  stateDirectory: string
  userDataDir: string
  appPath: string
  resourcesPath: string
  appVersion: string
  isPackaged: boolean
  startedBy: string
  launchedBy?: DaemonLaunchedBy
  hop?: 'app' | 'supervisor'
}): NodeJS.ProcessEnv {
  const source = remoteNetworkEnv(input.source ?? process.env)
  const env: NodeJS.ProcessEnv = {}
  for (const key of FORWARDED_ENV) if (source[key] !== undefined) env[key] = source[key]
  const approvalMs = Number(source.SCRY_TEST_APPROVAL_MS)
  const test = input.hop === 'supervisor' ? source.SCRY_APPROVAL_TEST_HOP : source.SCRY_TEST_APP
  if (test === '1' && Number.isSafeInteger(approvalMs) && approvalMs > 0 && approvalMs < 600_000) {
    env.SCRY_TEST_APPROVAL_MS = String(approvalMs)
    env.SCRY_APPROVAL_TEST_HOP = '1'
  }
  return {
    ...env,
    ...smokeFixtureEnvironment(source, input.hop),
    ELECTRON_RUN_AS_NODE: '1',
    SCRY_DAEMON_STATE_DIR: input.stateDirectory,
    SCRY_DAEMON_USER_DATA_DIR: input.userDataDir,
    SCRY_DAEMON_APP_PATH: input.appPath,
    SCRY_DAEMON_RESOURCES_PATH: input.resourcesPath,
    SCRY_DAEMON_APP_VERSION: input.appVersion,
    SCRY_DAEMON_PACKAGED: input.isPackaged ? '1' : '0',
    SCRY_DAEMON_STARTED_BY: input.startedBy,
    ...(input.launchedBy ? { SCRY_DAEMON_LAUNCHED_BY: input.launchedBy } : {})
  }
}

export function launchDaemonOnce(input: {
  executable: string
  daemonEntry: string
  env: NodeJS.ProcessEnv
  signal?: AbortSignal
  stopTimeoutMs?: number
}): Promise<DaemonExit> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const child = spawn(input.executable, [input.daemonEntry], {
      env: input.env,
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true
    })
    let diagnostic = ''
    child.stderr?.on('data', (chunk) => {
      if (diagnostic.length < 4096) diagnostic += String(chunk).slice(0, 4096 - diagnostic.length)
    })
    let stopRequested = false
    let stopTimer: NodeJS.Timeout | undefined
    const stop = (): void => {
      if (stopRequested) return
      stopRequested = true
      child.kill('SIGTERM')
      stopTimer = setTimeout(() => {
        resolve({ code: null, signal: null, ...(child.pid !== undefined ? { pid: child.pid } : {}), runtimeMs: Date.now() - startedAt, reason: STOP_TIMEOUT_REASON, stopRequested })
      }, input.stopTimeoutMs ?? DAEMON_STOP_TIMEOUT_MS)
    }
    child.once('error', (error) => {
      if (!stopRequested) reject(error)
    })
    child.once('exit', (code, signal) => {
      if (stopTimer) clearTimeout(stopTimer)
      input.signal?.removeEventListener('abort', stop)
      const reason = reasonFromDiagnostic(diagnostic)
      resolve({ code, signal, ...(child.pid !== undefined ? { pid: child.pid } : {}), runtimeMs: Date.now() - startedAt, ...(reason ? { reason } : {}), ...(stopRequested ? { stopRequested } : {}) })
    })
    if (input.signal?.aborted) stop()
    else input.signal?.addEventListener('abort', stop, { once: true })
  })
}
