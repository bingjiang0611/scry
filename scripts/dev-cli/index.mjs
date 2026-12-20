#!/usr/bin/env node
import { probeAllAbis } from './abi.mjs'
import { DevCliError, errorEnvelope, okEnvelope, resolveRepoRoot, writeOutput } from './protocol.mjs'

const help = `Usage: scry-dev [--json] <command>

Commands:
  abi status   Probe SQLite and PTY in both Node and Electron
  --help       Show this help`

const args = process.argv.slice(2)
const json = args.includes('--json')
const positionals = args.filter(arg => arg !== '--json')
const command = positionals.join(' ') || 'help'
const startedAt = Date.now()
const repoRoot = resolveRepoRoot()
const meta = () => ({ repoRoot, elapsedMs: Date.now() - startedAt })

try {
  if (!positionals.length || positionals.includes('--help') || positionals.includes('-h')) {
    writeOutput(okEnvelope({ command: 'help', data: help, meta: meta() }), { json })
  } else if (command === 'abi status') {
    const data = probeAllAbis(repoRoot)
    writeOutput(okEnvelope({ command, data, meta: meta() }), { json })
  } else {
    throw new DevCliError('Unknown command', { code: 'unknown_command', hint: 'Run scry-dev --help.' })
  }
} catch (error) {
  const envelope = errorEnvelope({ command, error, meta: meta() })
  writeOutput(envelope, { json })
  process.exitCode = envelope.error.exitCode
}
