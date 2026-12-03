import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { writeFileSync } from 'node:fs'
import { baselineFromReport } from './discovery.js'
import { hasSeverityAtLeast, parseSeverity, renderSarif, scanMcp } from './scan.js'
import { type CliResult, type ScanOptions, type ScanReport } from './types.js'

const DISCOVERY_VALUE_FLAGS = ['--config', '--config-dir', '--server-dir', '--package', '--baseline']

const SCAN_VALUE_FLAGS = new Set([...DISCOVERY_VALUE_FLAGS, '--format', '--out', '--output', '--evidence-bundle', '--fail-on'])

const INVENTORY_VALUE_FLAGS = new Set(DISCOVERY_VALUE_FLAGS)

const BASELINE_WRITE_VALUE_FLAGS = new Set(['--report', '--out', '--output'])

export function runCli(argv: string[], io: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): CliResult {
  const command = argv[0] ?? 'help'
  if (command === 'help' || command === '--help' || command === '-h') {
    return { report: scanMcp({ configPaths: [] }), text: helpText(), exitCode: 0 }
  }
  if (command === 'inventory') {
    const parsed = parseOptions(argv.slice(1), io.cwd, INVENTORY_VALUE_FLAGS)
    rejectPositional(parsed.positional, 'inventory')
    const report = scanMcp(parsed.options)
    return { report, text: `${JSON.stringify(report.targets, null, 2)}\n`, exitCode: 0 }
  }
  if (command === 'baseline' && argv[1] === 'write') {
    const parsed = parseOptions(argv.slice(2), io.cwd, BASELINE_WRITE_VALUE_FLAGS)
    const explicitReport = parsed.readArg('--report')
    if (explicitReport && parsed.positional.length > 0) throw new Error(`unexpected argument for baseline write: ${parsed.positional[0]}`)
    if (!explicitReport && parsed.positional.length > 1) throw new Error(`unexpected argument for baseline write: ${parsed.positional[1]}`)
    const reportPath = explicitReport ?? parsed.positional[0]
    const out = parsed.readArg('--out') ?? parsed.readArg('--output')
    if (!reportPath || !out) throw new Error('baseline write requires <report> and --out <file>')
    const report = JSON.parse(readFileSync(resolvePath(reportPath, io.cwd), 'utf8')) as ScanReport
    writeFileSync(resolvePath(out, io.cwd), `${JSON.stringify(baselineFromReport(report), null, 2)}\n`)
    return { report, text: `baseline written: ${out}\n`, exitCode: 0 }
  }
  if (command !== 'scan') throw new Error(`unknown command: ${command}`)
  const parsed = parseOptions(argv.slice(1), io.cwd, SCAN_VALUE_FLAGS)
  rejectPositional(parsed.positional, 'scan')
  const report = scanMcp(parsed.options)
  const format = parsed.readArg('--format') ?? 'json'
  if (format !== 'json' && format !== 'sarif') throw new Error(`invalid --format: ${format}`)
  const out = parsed.readArg('--out') ?? parsed.readArg('--output')
  const evidenceOut = parsed.readArg('--evidence-bundle')
  const failOn = parsed.readArg('--fail-on')
  const failOnSeverity = failOn ? parseSeverity(failOn) : undefined
  const payload = format === 'sarif' ? renderSarif(report) : report
  const text = `${JSON.stringify(payload, null, 2)}\n`
  if (out) writeFileSync(resolvePath(out, io.cwd), text)
  if (evidenceOut) writeFileSync(resolvePath(evidenceOut, io.cwd), `${JSON.stringify(report, null, 2)}\n`)
  const exitCode = failOnSeverity && hasSeverityAtLeast(report.findings, failOnSeverity) ? 2 : 0
  return { report, text: out ? '' : text, exitCode }
}

function parseOptions(args: string[], cwd: string | undefined, allowedValueFlags: Set<string>): { options: ScanOptions; positional: string[]; readArg: (name: string) => string | undefined } {
  const values = new Map<string, string[]>()
  const positional: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg.startsWith('-') && !arg.startsWith('--')) throw new Error(`unknown option: ${arg}`)
    if (!arg.startsWith('--')) {
      positional.push(arg)
      continue
    }
    const eq = arg.indexOf('=')
    const name = eq > 0 ? arg.slice(0, eq) : arg
    if (!allowedValueFlags.has(name)) throw new Error(`unknown option: ${name}`)
    if (eq > 0) {
      const value = arg.slice(eq + 1)
      if (!value) throw new Error(`missing value for ${name}`)
      values.set(name, [...(values.get(name) ?? []), value])
      continue
    }
    const next = args[i + 1]
    if (!next || next.startsWith('--')) throw new Error(`missing value for ${arg}`)
    values.set(arg, [...(values.get(arg) ?? []), next])
    i += 1
  }
  const readArg = (name: string): string | undefined => values.get(name)?.at(-1)
  const readMany = (name: string): string[] => values.get(name) ?? []
  const options: ScanOptions = {
    configPaths: readMany('--config').length ? readMany('--config').map((p) => resolvePath(p, cwd)) : undefined,
    configDir: readArg('--config-dir') ? resolvePath(readArg('--config-dir') as string, cwd) : undefined,
    serverDir: readArg('--server-dir') ? resolvePath(readArg('--server-dir') as string, cwd) : undefined,
    packageSpec: readArg('--package'),
    baselinePath: readArg('--baseline') ? resolvePath(readArg('--baseline') as string, cwd) : undefined,
    cwd: cwd ? resolve(cwd) : undefined
  }
  return { options, positional, readArg }
}

function rejectPositional(positional: string[], command: string): void {
  if (positional.length > 0) throw new Error(`unexpected argument for ${command}: ${positional[0]}`)
}

function resolvePath(path: string, cwd?: string): string {
  if (path.startsWith('/')) return path
  return resolve(cwd ?? process.cwd(), path)
}

function helpText(): string {
  return `mcpguard

Usage:
  mcpguard scan [--config file] [--config-dir dir] [--server-dir dir] [--package spec] [--baseline file] [--format json|sarif] [--out file] [--evidence-bundle file] [--fail-on high]
  mcpguard inventory [--config file] [--config-dir dir] [--server-dir dir] [--package spec]
  mcpguard baseline write <report.json> --out baseline.json

P1 is static and local-only: it never executes MCP servers, never starts OAuth, and never uploads data.
`
}
