import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { daemonLaunchEnvironment, launchDaemonOnce, superviseDaemon } from './supervisor'
import { createDaemonLogSink, precreateDaemonLog, daemonLogPath } from './daemon-log'

const waitFor = async (predicate: () => boolean): Promise<void> => {
  const deadline = Date.now() + 5_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

const roots: string[] = []
const root = (): string => { const value = mkdtempSync(join(tmpdir(), 'scry-supervisor-')); roots.push(value); return value }
afterEach(() => { roots.splice(0).forEach((value) => rmSync(value, { recursive: true, force: true })) })

describe('daemon supervisor', () => {
  it('forwards a shorter approval window across both hops only for a test App', () => {
    const base = { stateDirectory: '/s', userDataDir: '/u', appPath: '/a', resourcesPath: '/r', appVersion: '1', isPackaged: false, startedBy: 'x' }
    const launch = (source: NodeJS.ProcessEnv) => daemonLaunchEnvironment({
      ...base, source: daemonLaunchEnvironment({ ...base, source }), hop: 'supervisor'
    })
    const env = { SCRY_TEST_APPROVAL_MS: '20000' }
    expect(launch(env).SCRY_TEST_APPROVAL_MS).toBeUndefined()
    expect(launch({ ...env, SCRY_TEST_APP: '1' }).SCRY_TEST_APPROVAL_MS).toBe('20000')
    expect(launch({ SCRY_TEST_APP: '1', SCRY_TEST_APPROVAL_MS: '900000' }).SCRY_TEST_APPROVAL_MS).toBeUndefined()
  })

  it('uses bounded exponential restart and leaves a readable failure record', async () => {
    const directory = root()
    const delays: number[] = []
    let launches = 0
    const result = await superviseDaemon({
      directory,
      maxRestarts: 3,
      baseDelayMs: 100,
      maxDelayMs: 250,
      launch: async () => { launches += 1; return { code: 7, signal: null } },
      sleep: async (ms) => { delays.push(ms) },
      now: () => 1234
    })
    expect(result).toEqual({ status: 'exhausted', attempts: 4 })
    expect(launches).toBe(4)
    expect(delays).toEqual([100, 200, 250])
    expect(JSON.parse(readFileSync(join(directory, 'supervisor-failure.json'), 'utf8'))).toEqual({
      version: 1, failedAt: 1234, attempts: 4, lastExit: { code: 7, signal: null }
    })
  })

  it('records bounded unexpected exit evidence without raw stderr', async () => {
    const directory = root()
    const lines: string[] = []
    const result = await superviseDaemon({
      directory, maxRestarts: 0, now: () => 4321, log: line => { lines.push(line) },
      launch: async () => ({ code: 1, signal: null, runtimeMs: 1200 })
    })
    expect(result).toEqual({ status: 'exhausted', attempts: 1 })
    expect(lines).toEqual(['daemon.supervisor-exit code=1 signal=null runtimeMs=1200 attempts=1 pid=null at=4321 outcome=exhausted'])

    const second: string[] = []
    await superviseDaemon({
      directory: root(), maxRestarts: 1, now: () => 4321, log: line => { second.push(line) },
      launch: async () => ({ code: 1, signal: 'SIGKILL', pid: 77, runtimeMs: 5, reason: 'remote_lease_owner_alive' }),
      sleep: async () => undefined
    })
    expect(second[0]).toBe('daemon.supervisor-exit code=1 signal=SIGKILL runtimeMs=5 attempts=1 pid=77 at=4321 outcome=restart reason=remote_lease_owner_alive')
  })

  it('logs restart, stop, timeout, peer and startup failure outcomes distinctly with pid and time', async () => {
    const directory = root()
    const lines: string[] = []
    let launches = 0
    const result = await superviseDaemon({
      directory, maxRestarts: 1, now: () => 5000, log: line => { lines.push(line) },
      sleep: async () => undefined,
      launch: async () => {
        launches += 1
        return launches === 1
          ? { code: 1, signal: null, pid: 11, runtimeMs: 100, reason: 'daemon_userdata_owned' }
          : { code: 0, signal: null, pid: 12, runtimeMs: 50 }
      }
    })
    expect(result).toEqual({ status: 'stopped', attempts: 2 })
    expect(lines).toEqual([
      'daemon.supervisor-exit code=1 signal=null runtimeMs=100 attempts=1 pid=11 at=5000 outcome=restart reason=daemon_userdata_owned',
      'daemon.supervisor-exit code=0 signal=null runtimeMs=50 attempts=2 pid=12 at=5000 outcome=stopped'
    ])

    for (const scenario of [
      { exit: { code: 3, signal: null, pid: 21, runtimeMs: 5 }, outcome: 'already-running', line: 'daemon.supervisor-exit code=3 signal=null runtimeMs=5 attempts=1 pid=21 at=5000 outcome=already-running' },
      { exit: { code: 4, signal: null, pid: 22, runtimeMs: 5, reason: 'daemon_startup_blocked' }, outcome: 'failed', line: 'daemon.supervisor-exit code=4 signal=null runtimeMs=5 attempts=1 pid=22 at=5000 outcome=failed reason=daemon_startup_blocked' },
      { exit: { code: 1, signal: null, pid: 23, runtimeMs: 5, stopRequested: true }, outcome: 'stopped', line: 'daemon.supervisor-exit code=1 signal=null runtimeMs=5 attempts=1 pid=23 at=5000 outcome=stopped' },
      { exit: { code: null, signal: null, pid: 24, runtimeMs: 5, reason: 'daemon_stop_timeout', stopRequested: true }, outcome: 'stop-timeout', line: 'daemon.supervisor-exit code=null signal=null runtimeMs=5 attempts=1 pid=24 at=5000 outcome=stop-timeout reason=daemon_stop_timeout' }
    ] as const) {
      const captured: string[] = []
      const outcome = await superviseDaemon({
        directory: root(), now: () => 5000, log: line => { captured.push(line) },
        launch: async () => scenario.exit as never
      })
      expect(outcome.status).toBe(scenario.outcome)
      expect(captured).toEqual([scenario.line])
    }
  })

  it('drops unknown prefixed and unbounded reasons from exit logs and failure records', async () => {
    for (const reason of ['daemon_secret_path_users_me', 'remote_secret_token_abcdef123', 'token /Users/me/secret']) {
      const directory = root()
      const lines: string[] = []
      const result = await superviseDaemon({
        directory, now: () => 1234, log: line => { lines.push(line) },
        launch: async () => ({ code: 2, signal: null, pid: 99, runtimeMs: 5, reason })
      })
      expect(result).toEqual({ status: 'failed', attempts: 1, reason: 'daemon_configuration_failed' })
      expect(lines).toEqual(['daemon.supervisor-exit code=2 signal=null runtimeMs=5 attempts=1 pid=99 at=1234 outcome=failed reason=daemon_configuration_failed'])
      const record = readFileSync(join(directory, 'supervisor-failure.json'), 'utf8')
      expect(record).toContain('daemon_configuration_failed')
      expect(record).not.toContain('secret')
      expect(record).not.toContain('/Users/me')
    }
  })

  it('accepts verified startup failure codes and rejects prefix-only lookalikes from stderr', async () => {
    const directory = root()
    const accepted = join(directory, 'accepted.mjs')
    writeFileSync(accepted, "process.stderr.write('daemon_config_missing_scry_daemon_state_dir\\n'); process.exit(4)\n")
    await expect(launchDaemonOnce({ executable: process.execPath, daemonEntry: accepted, env: process.env }))
      .resolves.toMatchObject({ code: 4, reason: 'daemon_config_missing_scry_daemon_state_dir' })
    const mode = join(directory, 'mode.mjs')
    writeFileSync(mode, "process.stderr.write('daemon_socket_mode_644\\n'); process.exit(4)\n")
    await expect(launchDaemonOnce({ executable: process.execPath, daemonEntry: mode, env: process.env }))
      .resolves.toMatchObject({ code: 4, reason: 'daemon_socket_mode_644' })
    const rejected = join(directory, 'rejected.mjs')
    writeFileSync(rejected, "process.stderr.write('daemon_secret_path_users_me_abcdef\\n'); process.exit(1)\n")
    const result = await launchDaemonOnce({ executable: process.execPath, daemonEntry: rejected, env: process.env })
    expect(result.reason).toBeUndefined()
    expect(JSON.stringify(result)).not.toContain('secret')
    expect(JSON.stringify(result)).not.toContain('users_me')
  })

  it('keeps restarting when the log sink throws', async () => {
    const directory = root()
    let launches = 0
    const result = await superviseDaemon({
      directory, maxRestarts: 1, sleep: async () => undefined,
      log: () => { throw new Error('disk full') },
      launch: async () => { launches += 1; return { code: 1, signal: null, runtimeMs: 5 } }
    })
    expect(result).toEqual({ status: 'exhausted', attempts: 2 })
    expect(launches).toBe(2)
    expect(JSON.parse(readFileSync(join(directory, 'supervisor-failure.json'), 'utf8'))).toMatchObject({
      attempts: 2, lastExit: { code: 1, signal: null }
    })
  })

  it('writes exit and recovery evidence to daemon.log across a real restart, with pid and time', async () => {
    const directory = root()
    const stateDirectory = join(directory, 'state')
    const userDataDir = join(directory, 'user')
    const entry = join(directory, 'crash-once.mjs')
    const counter = join(directory, 'runs')
    precreateDaemonLog(userDataDir)
    const logPath = daemonLogPath(userDataDir)
    writeFileSync(entry, [
      "import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'",
      `const counter = ${JSON.stringify(counter)}`,
      `const log = ${JSON.stringify(logPath)}`,
      'let runs = 0',
      "try { runs = Number(readFileSync(counter, 'utf8')) } catch {}",
      'writeFileSync(counter, String(runs + 1))',
      "if (runs === 0) { process.stderr.write('daemon_lock_identity_unavailable: /Users/me/secret\\n'); process.exit(1) }",
      "appendFileSync(log, 'daemon.orchestration-on-ready recoveredInterrupted=2\\n')",
      'process.exit(0)'
    ].join('\n'))
    const sink = createDaemonLogSink(userDataDir)
    const result = await superviseDaemon({
      directory: stateDirectory,
      maxRestarts: 1,
      sleep: async () => undefined,
      log: (line) => { sink(line) },
      launch: () => launchDaemonOnce({ executable: process.execPath, daemonEntry: entry, env: process.env })
    })
    expect(result).toEqual({ status: 'stopped', attempts: 2 })
    const log = readFileSync(logPath, 'utf8')
    expect(log).not.toContain('secret')
    expect(log).not.toContain('/Users/me')
    expect(log).toMatch(/daemon\.supervisor-exit code=1 signal=null runtimeMs=\d+ attempts=1 pid=\d+ at=\d+ outcome=restart reason=daemon_lock_identity_unavailable/)
    expect(log).toContain('daemon.orchestration-on-ready recoveredInterrupted=2')
    expect(log).toMatch(/daemon\.supervisor-exit code=0 signal=null runtimeMs=\d+ attempts=2 pid=\d+ at=\d+ outcome=stopped/)
  })

  it('does not restart a clean exit or an already-running peer', async () => {
    for (const code of [0, 3]) {
      let launches = 0
      const result = await superviseDaemon({ directory: root(), launch: async () => { launches += 1; return { code, signal: null } } })
      expect(result).toEqual({ status: code === 0 ? 'stopped' : 'already-running', attempts: 1 })
      expect(launches).toBe(1)
    }
  })

  it('does not retry a known configuration failure and records only its code', async () => {
    const directory = root()
    let launches = 0
    const result = await superviseDaemon({
      directory,
      launch: async () => { launches += 1; return { code: 2, signal: null, reason: 'daemon_paths_missing', runtimeMs: 5 } as never }
    })
    expect(launches).toBe(1)
    expect(result).toEqual({ status: 'failed', attempts: 1, reason: 'daemon_paths_missing' })
    expect(JSON.parse(readFileSync(join(directory, 'supervisor-failure.json'), 'utf8')).reason).toBe('daemon_paths_missing')
  })

  it('does not retry a deterministic remote lease failure', async () => {
    const directory = root()
    let launches = 0
    const result = await superviseDaemon({
      directory,
      launch: async () => { launches += 1; return { code: 4, signal: null, reason: 'remote_lease_owner_alive', runtimeMs: 5 } }
    })
    expect(launches).toBe(1)
    expect(result).toEqual({ status: 'failed', attempts: 1, reason: 'remote_lease_owner_alive' })
    const record = JSON.parse(readFileSync(join(directory, 'supervisor-failure.json'), 'utf8'))
    expect(record.reason).toBe('remote_lease_owner_alive')
    expect(record.lastExit).toEqual({ code: 4, signal: null })
  })

  it('captures a bounded remote lease reason from stderr without the body', async () => {
    const directory = root()
    const entry = join(directory, 'fail-lease.mjs')
    writeFileSync(entry, "process.stderr.write('remote_lease_identity_unverifiable: /Users/me/secret body\\n'); process.exit(4)\n")
    const result = await launchDaemonOnce({ executable: process.execPath, daemonEntry: entry, env: process.env })
    expect(result).toMatchObject({ code: 4, signal: null, reason: 'remote_lease_identity_unverifiable' })
    expect(JSON.stringify(result)).not.toContain('secret body')
    expect(JSON.stringify(result)).not.toContain('/Users/me')
  })

  it('captures only a bounded daemon error code from stderr', async () => {
    const directory = root()
    const entry = join(directory, 'fail.mjs')
    writeFileSync(entry, "process.stderr.write('daemon_paths_missing: secret body\\n'); process.exit(2)\n")
    const result = await launchDaemonOnce({ executable: process.execPath, daemonEntry: entry, env: process.env })
    expect(result).toMatchObject({ code: 2, signal: null, reason: 'daemon_paths_missing' })
    expect(JSON.stringify(result)).not.toContain('secret body')
  })

  it('on stop forwards one SIGTERM and resolves only after the daemon has exited', async () => {
    const directory = root()
    const entry = join(directory, 'slow-stop.mjs')
    const marker = join(directory, 'cleanup-done')
    const signals = join(directory, 'signals')
    const ready = join(directory, 'ready')
    writeFileSync(entry, [
      "import { appendFileSync, writeFileSync } from 'node:fs'",
      "process.on('SIGTERM', () => {",
      `  appendFileSync(${JSON.stringify(signals)}, 'TERM\\n')`,
      `  setTimeout(() => { writeFileSync(${JSON.stringify(marker)}, 'done'); process.exit(0) }, 400)`,
      '})',
      `writeFileSync(${JSON.stringify(ready)}, 'ready')`,
      'setInterval(() => {}, 1000)'
    ].join('\n'))
    const abort = new AbortController()
    const launched = launchDaemonOnce({ executable: process.execPath, daemonEntry: entry, env: process.env, signal: abort.signal })
    await waitFor(() => existsSync(ready))
    abort.abort()
    abort.abort()
    const result = await launched
    expect(existsSync(marker)).toBe(true)
    expect(readFileSync(signals, 'utf8')).toBe('TERM\n')
    expect(result).toMatchObject({ code: 0, signal: null, stopRequested: true })
  })

  it('reports daemon_stop_timeout when the daemon outlives the stop bound, without a second signal', async () => {
    const directory = root()
    const entry = join(directory, 'stuck-stop.mjs')
    const signals = join(directory, 'signals')
    const ready = join(directory, 'ready')
    writeFileSync(entry, [
      "import { appendFileSync, writeFileSync } from 'node:fs'",
      `process.on('SIGTERM', () => { appendFileSync(${JSON.stringify(signals)}, 'TERM\\n') })`,
      `writeFileSync(${JSON.stringify(ready)}, 'ready')`,
      'setTimeout(() => process.exit(0), 2000)'
    ].join('\n'))
    const abort = new AbortController()
    const launched = launchDaemonOnce({ executable: process.execPath, daemonEntry: entry, env: process.env, signal: abort.signal, stopTimeoutMs: 300 })
    await waitFor(() => existsSync(ready))
    abort.abort()
    const result = await launched
    expect(result).toMatchObject({ code: null, signal: null, reason: 'daemon_stop_timeout', stopRequested: true })
    expect(readFileSync(signals, 'utf8')).toBe('TERM\n')
  })

  it('stops without restarting once a stop was requested, whatever the exit code', async () => {
    const abort = new AbortController()
    let launches = 0
    const result = await superviseDaemon({
      directory: root(),
      stopSignal: abort.signal,
      launch: async () => { launches += 1; abort.abort(); return { code: 1, signal: null, stopRequested: true } },
      sleep: async () => undefined
    })
    expect(result).toEqual({ status: 'stopped', attempts: 1 })
    expect(launches).toBe(1)
  })

  it('reports a stop timeout without writing a launch failure record', async () => {
    const directory = root()
    const result = await superviseDaemon({
      directory,
      launch: async () => ({ code: null, signal: null, reason: 'daemon_stop_timeout', stopRequested: true })
    })
    expect(result).toEqual({ status: 'stop-timeout', attempts: 1 })
    expect(existsSync(join(directory, 'supervisor-failure.json'))).toBe(false)
  })

  it('does not launch again when the stop arrives during the restart delay', async () => {
    const abort = new AbortController()
    let launches = 0
    const result = await superviseDaemon({
      directory: root(),
      stopSignal: abort.signal,
      launch: async () => { launches += 1; return { code: 1, signal: null } },
      sleep: async () => { abort.abort() }
    })
    expect(result).toEqual({ status: 'stopped', attempts: 1 })
    expect(launches).toBe(1)
  })

  it('sets launchedBy only from its explicit argument, never from the source environment', () => {
    const base = { stateDirectory: '/s', userDataDir: '/u', appPath: '/a', resourcesPath: '/r', appVersion: '1', isPackaged: true, startedBy: 'x' }
    const source = { HOME: '/h', SCRY_DAEMON_LAUNCHED_BY: 'service' }
    expect('SCRY_DAEMON_LAUNCHED_BY' in daemonLaunchEnvironment({ ...base, source })).toBe(false)
    expect(daemonLaunchEnvironment({ ...base, source, launchedBy: 'app' }).SCRY_DAEMON_LAUNCHED_BY).toBe('app')
  })

  it('preserves explicit proxy settings at both hops without inheriting arbitrary launcher settings', () => {
    const base = { stateDirectory: '/s', userDataDir: '/u', appPath: '/a', resourcesPath: '/r', appVersion: '1', isPackaged: true, startedBy: 'x' }
    const proxy = { HTTP_PROXY: 'http://localhost:8080', HTTPS_PROXY: 'http://localhost:8081', ALL_PROXY: 'socks5://localhost:8082',
      NO_PROXY: 'localhost,127.0.0.1', http_proxy: 'http://localhost:8083', https_proxy: 'http://localhost:8084',
      all_proxy: 'socks5://localhost:8085', no_proxy: '::1', NODE_USE_ENV_PROXY: '0' }
    const source = { ...proxy, NODE_OPTIONS: '--require /x', PROXY_PASSWORD: 'fixture', SCRY_TEST_APP: '1' }
    const supervisor = daemonLaunchEnvironment({ ...base, source })
    const daemon = daemonLaunchEnvironment({ ...base, source: supervisor, hop: 'supervisor' })
    for (const env of [supervisor, daemon]) {
      expect(env).toMatchObject(proxy)
      expect(env).not.toHaveProperty('NODE_OPTIONS')
      expect(env).not.toHaveProperty('PROXY_PASSWORD')
    }
    expect(daemonLaunchEnvironment({ ...base, source: {} })).not.toHaveProperty('HTTPS_PROXY')
  })

  it('forwards tunables and drops retired orchestration and relay settings', () => {
    const base = { stateDirectory: '/s', userDataDir: '/u', appPath: '/a', resourcesPath: '/r', appVersion: '1', isPackaged: true, startedBy: 'x' }
    const env = daemonLaunchEnvironment({
      ...base,
      source: {
        HOME: '/h',
        SCRY_REMOTE_RELAY_ENABLED: '0',
        SCRY_ORCHESTRATION: 'shadow',
        SCRY_ORCHESTRATION_FULLFSYNC: '1',
        SCRY_REMOTE_RELAY_SSH: 'host',
        NODE_OPTIONS: '--require /x'
      }
    })
    expect(env.HOME).toBe('/h')
    expect(env.SCRY_REMOTE_RELAY_ENABLED).toBe('0')
    expect('SCRY_ORCHESTRATION' in env).toBe(false)
    expect(env.SCRY_ORCHESTRATION_FULLFSYNC).toBe('1')
    expect('SCRY_REMOTE_RELAY_SSH' in env).toBe(false)
    expect('NODE_OPTIONS' in env).toBe(false)
  })

  it('keeps packaged test launches off the public relay and LAN across both hops', () => {
    const base = { stateDirectory: '/s', userDataDir: '/u', appPath: '/a', resourcesPath: '/r', appVersion: '1', isPackaged: true, startedBy: 'x' }
    const launch = (source: NodeJS.ProcessEnv) => daemonLaunchEnvironment({
      ...base, source: daemonLaunchEnvironment({ ...base, source }), hop: 'supervisor'
    })
    const isolated = launch({ SCRY_TEST_APP: '1' })
    expect(isolated).toMatchObject({ SCRY_REMOTE_HOST: '0', SCRY_REMOTE_RELAY_ENABLED: '0', SCRY_REMOTE_LAN: '0' })
    expect(isolated.SCRY_TEST_APP).toBeUndefined()
    const desktop = launch({ SCRY_TEST_APP: '1', SCRY_REMOTE_HOST: '1' })
    expect(desktop).toMatchObject({ SCRY_REMOTE_HOST: '1', SCRY_REMOTE_RELAY_ENABLED: '0', SCRY_REMOTE_LAN: '0' })
    const ws = JSON.stringify({ url: 'ws://127.0.0.1:12345', token: 'fixture' })
    const privateRelay = launch({ SCRY_TEST_APP: '1', SCRY_REMOTE_HOST: '1', SCRY_REMOTE_RELAY_WS: ws })
    expect(privateRelay.SCRY_REMOTE_RELAY_WS).toBe(ws)
    expect(privateRelay.SCRY_REMOTE_RELAY_ENABLED).not.toBe('0')
    const production = launch({})
    expect(production.SCRY_REMOTE_HOST).toBeUndefined()
    expect(production.SCRY_REMOTE_RELAY_ENABLED).toBeUndefined()
    expect(production.SCRY_REMOTE_LAN).toBeUndefined()
  })

  it('hands the smoke fixture inputs on only for a test instance that asked for the daemon fixture (S3)', () => {
    const base = { stateDirectory: '/s', userDataDir: '/u', appPath: '/a', resourcesPath: '/r', appVersion: '1', isPackaged: false, startedBy: 'x' }
    const fixture = {
      SCRY_ELECTRON_SMOKE_CONVERSATIONS: '1', SCRY_ELECTRON_SMOKE_SIDE_CHAT: '1', SCRY_ELECTRON_SMOKE_INPUTS: '/t/inputs',
      SCRY_ELECTRON_SMOKE_CALLS: '/t/calls', SCRY_ELECTRON_SMOKE_IDENTITY: 'id', SCRY_ELECTRON_SMOKE_READER: '1', SCRY_ELECTRON_SMOKE_READS: '/t/reads',
      SCRY_CONCURRENT_PROBE: '/t/probe.cjs', SCRY_CONCURRENT_LOG: '/t/probe.jsonl', SCRY_CONCURRENT_ROLE: 'main', SCRY_CLI_PATH: '/t/scry'
    }
    const keys = Object.keys(fixture)
    for (const source of [{ ...fixture }, { ...fixture, SCRY_TEST_APP: '1' }, { ...fixture, SCRY_DAEMON_SMOKE_PROVIDER: '1' }]) {
      const env = daemonLaunchEnvironment({ ...base, source })
      for (const key of keys) expect(key in env, key).toBe(false)
    }
    const supervisorEnv = daemonLaunchEnvironment({ ...base, source: { ...fixture, SCRY_TEST_APP: '1', SCRY_DAEMON_SMOKE_PROVIDER: '1' } })
    for (const key of keys) expect(supervisorEnv[key], key).toBe(fixture[key as keyof typeof fixture])
    expect('SCRY_TEST_APP' in supervisorEnv).toBe(false)
    const daemonEnv = daemonLaunchEnvironment({ ...base, source: supervisorEnv, hop: 'supervisor' })
    for (const key of keys) expect(daemonEnv[key], key).toBe(fixture[key as keyof typeof fixture])
  })

  it('does not take a daemon state directory as proof of a fixture hop', () => {
    const base = { stateDirectory: '/s', userDataDir: '/u', appPath: '/a', resourcesPath: '/r', appVersion: '1', isPackaged: false, startedBy: 'x' }
    const fixture = { SCRY_ELECTRON_SMOKE_INPUTS: '/t/inputs', SCRY_ELECTRON_SMOKE_CALLS: '/t/calls', SCRY_ELECTRON_SMOKE_SIDE_CHAT: '1' }
    const env = daemonLaunchEnvironment({ ...base, source: { ...fixture, SCRY_DAEMON_SMOKE_PROVIDER: '1', SCRY_DAEMON_STATE_DIR: '/elsewhere' } })
    for (const key of Object.keys(fixture)) expect(key in env, key).toBe(false)
    expect('SCRY_DAEMON_SMOKE_FIXTURE_HOP' in env).toBe(false)
    const normal = daemonLaunchEnvironment({ ...base, source: { SCRY_DAEMON_SMOKE_PROVIDER: '1' } })
    expect('SCRY_DAEMON_SMOKE_FIXTURE_HOP' in normal).toBe(false)
    const next = daemonLaunchEnvironment({ ...base, source: { ...normal, ...fixture }, hop: 'supervisor' })
    for (const key of Object.keys(fixture)) expect(key in next, key).toBe(false)
    const spoofed = daemonLaunchEnvironment({ ...base, source: { ...fixture, SCRY_DAEMON_SMOKE_PROVIDER: '1', SCRY_DAEMON_SMOKE_FIXTURE_HOP: '1' } })
    for (const key of Object.keys(fixture)) expect(key in spoofed, key).toBe(false)
  })

  it('resets its restart budget after a stable run', async () => {
    const directory = root()
    const exits = [
      { code: 1, signal: null, runtimeMs: 1 },
      { code: 1, signal: null, runtimeMs: 60_001 },
      { code: 1, signal: null, runtimeMs: 1 },
      { code: 0, signal: null, runtimeMs: 1 }
    ]
    const result = await superviseDaemon({
      directory,
      maxRestarts: 2,
      stableRunMs: 60_000,
      launch: async () => exits.shift()! as never,
      sleep: async () => undefined
    } as Parameters<typeof superviseDaemon>[0])
    expect(result).toEqual({ status: 'stopped', attempts: 4 })
  })
})
