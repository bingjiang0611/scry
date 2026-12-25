#!/usr/bin/env node
import { commandHelp, outputMode, parseCommand } from './cli-args.mjs'
import { commands, exitCodes } from './commands.mjs'
import { DevCliError, EXIT_AWAITING_INPUT, EXIT_ERROR, EXIT_NOT_FOUND, EXIT_UNKNOWN_TIMEOUT,
  errorEnvelope, okEnvelope, resolveRepoRoot, writeOutput, writeStreamFrame } from './protocol.mjs'

const argv = process.argv.slice(2)
const repoRoot = resolveRepoRoot()
const callerCwd = process.env.npm_lifecycle_event === 'devctl' && process.env.INIT_CWD || process.cwd()
const startedAt = Date.now()
const { json, jsonl } = outputMode(argv)
const cancel = new AbortController()
let command = 'help'
let streaming = jsonl && !json
let timer
const meta = () => ({ repoRoot, elapsedMs: Date.now() - startedAt })
const interrupt = () => cancel.abort(new DevCliError('Interrupted; any backend run was not cancelled', {
  code: 'interrupted', exitCode: EXIT_UNKNOWN_TIMEOUT
}))
const deadline = (/** @type {number} */ ms) => {
  timer = setTimeout(() => cancel.abort(new DevCliError('Subscription deadline expired', {
    code: 'subscribe_timeout', exitCode: EXIT_UNKNOWN_TIMEOUT
  })), ms)
}

try {
  if (json && jsonl) throw new DevCliError('Choose --json or --jsonl, not both', { code: 'invalid_output_mode' })
  const parsed = parseCommand(commands, argv, callerCwd, (name, node, options) => {
    command = name
    streaming = jsonl || !json && (node?.stream === true || Boolean(node?.stream && options[node.stream]))
  })
  const { node, options, help } = parsed
  if (help) streaming = jsonl
  else streaming = jsonl || node.stream === true || Boolean(node.stream && options[node.stream])
  if (json && streaming) throw new DevCliError('Streaming requires NDJSON, not --json', { code: 'invalid_output_mode' })
  if (streaming && !help) {
    process.on('SIGINT', interrupt)
    process.on('SIGTERM', interrupt)
    writeStreamFrame('started', { command })
  }
  const data = help ? commandHelp(node, parsed.command, exitCodes) : await node.run({ ...options, repoRoot }, {
    signal: cancel.signal, emit: streaming ? writeStreamFrame : undefined, deadline
  })
  cancel.signal.throwIfAborted()
  const result = /** @type {{exitCode?: number, status?: string, ok?: boolean, pass?: boolean, error?: unknown, healthy?: boolean, steps?: unknown[], deviations?: unknown[], warnings?: unknown[], buildId?: string}} */ (data)
  if (result?.status === 'unverified' && command !== 'chat rewind') {
    throw new DevCliError('Could not verify process cleanup', { code: 'cleanup_unverified', details: data })
  }
  if (command === 'daemon status' && !help && !Object.hasOwn(result, 'daemonInfo')) {
    throw new DevCliError('Daemon is not running', { code: 'daemon_not_running', exitCode: EXIT_NOT_FOUND, details: data })
  }
  const settlingChat = command === 'chat wait' || command === 'chat send'
  const awaitingInput = settlingChat && result?.status === 'awaiting_input' &&
    (result.exitCode === undefined || result.exitCode === EXIT_AWAITING_INPUT)
  const failedChat = settlingChat && ['failed', 'cancelled', 'interrupted', 'not_sent'].includes(result?.status)
  const failedSteer = command === 'chat steer' && ['not_sent', 'unknown'].includes(result?.status)
  const failedRewind = command === 'chat rewind' && !help && result?.status !== 'rewound'
  const exitCode = result?.exitCode || (awaitingInput ? EXIT_AWAITING_INPUT : 0)
  if ((exitCode !== 0 && !awaitingInput) || failedChat || failedSteer || failedRewind ||
      (command === 'daemon call' && result?.error) || result?.ok === false || result?.pass === false || result?.healthy === false) {
    throw new DevCliError('Command reported failure', { code: 'operation_failed',
      exitCode: exitCode || (failedSteer && result.status === 'unknown' ? EXIT_UNKNOWN_TIMEOUT : EXIT_ERROR), details: data })
  }
  const envelope = okEnvelope({ command: help ? 'help' : command, data, steps: result?.steps,
    meta: { ...meta(), buildId: result?.buildId, deviations: result?.deviations ?? [], warnings: result?.warnings ?? [] } })
  process.exitCode = exitCode
  if (streaming) writeStreamFrame('result', envelope)
  else writeOutput(envelope, { json })
} catch (error) {
  const envelope = errorEnvelope({ command, error: cancel.signal.reason ?? error, meta: meta() })
  process.exitCode = envelope.error.exitCode || EXIT_ERROR
  if (streaming && !json) writeStreamFrame('error', envelope)
  else writeOutput(envelope, { json })
} finally {
  clearTimeout(timer)
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', interrupt)
}
