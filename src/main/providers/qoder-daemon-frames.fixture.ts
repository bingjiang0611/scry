import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Secrets carried by the MCP fixtures; neither may appear on any argv. */
export const DAEMON_TRUSTED_SECRET = 'daemon-trusted-secret-7'
export const DAEMON_UNTRUSTED_SECRET = 'daemon-untrusted-secret-9'

export const trustedDaemonMcp = {
  remote: {
    type: 'http' as const,
    url: 'https://mcp.example.test/mcp',
    headers: { 'X-Api-Key': DAEMON_TRUSTED_SECRET }
  }
}

export interface DaemonFrameRecord {
  argv: string[]
  frames: Array<{ type: string; request?: { type?: string; request_id?: string }; [key: string]: unknown }>
}

/**
 * A stand-in qodercli daemon. The real SDK spawns it with `--sdk`, performs the
 * v2 handshake and then drives sessions over stdio control frames. The recorder
 * keeps every argv and frame so tests can prove that MCP config arrives over the
 * pipe instead of the command line, and that discovery files are never merged.
 */
export function createDaemonFrameRecorder(options: { holdOpenSession?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-daemon-frames-')))
  const recordPath = join(root, 'record.json')
  const executable = join(root, 'fake-qodercli')
  const holdOpenSession = options.holdOpenSession === true
  writeFileSync(executable, `#!${process.execPath}
const { renameSync, writeFileSync } = require('node:fs')
const recordPath = ${JSON.stringify(recordPath)}
const argv = process.argv.slice(2)
const state = { argv, frames: [] }
// Publish only completed snapshots: the test polls this path while the daemon runs.
const flush = () => {
  const tmpPath = recordPath + '.' + process.pid + '.tmp'
  writeFileSync(tmpPath, JSON.stringify(state), { mode: 0o600 })
  renameSync(tmpPath, recordPath)
}
flush()
const reply = (request) => {
  const type = request && request.request && request.request.type
  let response = {}
  if (type === 'daemon.initialize') {
    response = { daemon_protocol_version: 2, daemon_version: '1.1.113', capabilities: [
      'multi_session_v2', 'session_delete_v1', 'daemon_keep_alive_v1',
      'daemon_mcp_v1', 'daemon_enterprise_mcp_v1', 'daemon_mcp_events_v1'
    ] }
  } else if (type === 'daemon.open_session') {
    response = { session_id: 'session-fixture-1' }
  } else if (type === 'daemon.list_sessions') {
    response = { sessions: [] }
  } else if (type === 'daemon.close_session' || type === 'daemon.delete_session' || type === 'daemon.shutdown') {
    response = null
  }
  process.stdout.write(JSON.stringify({ type: 'control_response', response: {
    subtype: 'success', request_id: request.request_id, response
  } }) + '\\n')
}
let buf = ''
process.stdin.on('data', (chunk) => {
  buf += chunk
  let index
  while ((index = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, index)
    buf = buf.slice(index + 1)
    let frame
    try { frame = JSON.parse(line) } catch { continue }
    state.frames.push(frame)
    flush()
    const openSession = frame.request && frame.request.type === 'daemon.open_session'
    if (frame.type === 'control_request' && !(${holdOpenSession} && openSession)) reply(frame)
  }
})
setTimeout(() => process.exit(0), 8000)
`)
  chmodSync(executable, 0o755)
  return {
    executable,
    root,
    recordPath,
    /** True once the SDK actually spawned this daemon; a refused launch leaves no file. */
    launched(): boolean {
      return existsSync(recordPath)
    },
    read(): DaemonFrameRecord {
      return JSON.parse(readFileSync(recordPath, 'utf8')) as DaemonFrameRecord
    },
    /** Polls the recorder until `match` finds a frame or the deadline passes. */
    async waitForFrame(match: (frame: DaemonFrameRecord['frames'][number]) => boolean, timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        // A refused or failed launch never writes the record at all.
        const frames = this.launched() ? this.read().frames : []
        const found = frames.find(match)
        if (found) return found
        if (Date.now() > deadline) return undefined
        await new Promise((resolve) => setTimeout(resolve, 25))
      }
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    }
  }
}

/**
 * A daemon that reports why it cannot start and exits, like a CLI whose config is
 * invalid. The SDK owns this process (Scry no longer spawns the CLI itself), so the
 * only way the reason can reach the run's error is through the daemon's stderr.
 */
export function createDaemonExitRecorder(options: { stderr: string[]; exitCode?: number }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-daemon-exit-')))
  const recordPath = join(root, 'argv.json')
  const executable = join(root, 'fake-qodercli')
  writeFileSync(executable, `#!${process.execPath}
const { renameSync, writeFileSync } = require('node:fs')
const recordPath = ${JSON.stringify(recordPath)}
const tmpPath = recordPath + '.' + process.pid + '.tmp'
writeFileSync(tmpPath, JSON.stringify(process.argv.slice(2)), { mode: 0o600 })
renameSync(tmpPath, recordPath)
for (const line of ${JSON.stringify(options.stderr)}) process.stderr.write(line + '\\n')
process.exitCode = ${options.exitCode ?? 1}
`)
  chmodSync(executable, 0o755)
  return {
    executable,
    root,
    /** The argv the daemon was spawned with; a daemon launch must be exactly `--sdk`. */
    argv(): string[] {
      return JSON.parse(readFileSync(recordPath, 'utf8')) as string[]
    },
    launched(): boolean {
      return existsSync(recordPath)
    },
    cleanup() {
      rmSync(root, { recursive: true, force: true })
    }
  }
}
