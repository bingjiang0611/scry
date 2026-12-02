#!/usr/bin/env node
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** App-side directories that must never reach into the standalone recorder packages. */
export const APP_DIRS = ['src/main', 'src/daemon', 'src/host-runtime', 'src/shared', 'src/preload', 'src/renderer']

/** Recorder-owned roots: `src/core/turn-recorder` (daemon core) and `src/cli` (CLI command surface). */
export const FORBIDDEN_ROOTS = ['src/core/turn-recorder', 'src/cli']

const SOURCE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const TEST_FILE = /\.(test|spec|bench)\.[cm]?[jt]sx?$/
const TEST_DIR = /(^|\/)(__tests__|__mocks__|fixtures|test-utils)(\/|$)/

const IMPORT_RE =
  /(?:^|[^.\w])(?:import|export)\s[^;'"]*?from\s*['"]([^'"]+)['"]|(?:^|[^.\w])import\s*['"]([^'"]+)['"]|\bimport\s*\(\s*[`'"]([^`'"]+)[`'"]\s*\)|\bimport\s+[\w$]+\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g

function normalize(p) {
  return p.split(sep).join('/')
}

function isExempt(relPath) {
  return TEST_FILE.test(relPath) || TEST_DIR.test(relPath)
}

function walk(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules') continue
    const path = resolve(dir, entry.name)
    if (entry.isDirectory()) walk(path, out)
    else if (SOURCE_EXTS.some((ext) => entry.name.endsWith(ext))) out.push(path)
  }
  return out
}

const ESM_TO_SOURCE = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'], '.jsx': ['.tsx'] }

function sourceVariants(base) {
  const written = base.match(/\.[cm]?jsx?$/)?.[0]
  const rewrites = written ? (ESM_TO_SOURCE[written] ?? []).map((ext) => base.slice(0, -written.length) + ext) : []
  return [base, ...rewrites, ...SOURCE_EXTS.map((ext) => base + ext), ...SOURCE_EXTS.map((ext) => resolve(base, `index${ext}`))]
}

function resolveSpecifier(fromFile, specifier) {
  if (!specifier.startsWith('.')) return undefined
  const base = resolve(dirname(fromFile), specifier)
  const candidates = sourceVariants(base)
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      continue
    }
  }
  return undefined
}

function forbiddenTarget(target, root) {
  const rel = normalize(relative(root, target))
  return FORBIDDEN_ROOTS.some((forbidden) => rel === forbidden || rel.startsWith(`${forbidden}/`)) ? rel : undefined
}

/**
 * Every non-test App-side module that imports `src/core/turn-recorder` or `src/cli`.
 * An entry is `"<app file> -> <recorder file>"`; the gate keeps the list in
 * `scripts/app-import-boundary-allowlist.json` while W23 removes the coupling and
 * fails if the list is not empty under `--strict`.
 */
export function scanAppImportBoundary(root = repoRoot, appDirs = APP_DIRS) {
  const violations = []
  for (const dir of appDirs) {
    for (const file of walk(resolve(root, dir))) {
      const relFile = normalize(relative(root, file))
      if (isExempt(relFile)) continue
      const source = readFileSync(file, 'utf8')
      const seen = new Set()
      for (const match of source.matchAll(IMPORT_RE)) {
        const specifier = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]
        if (!specifier) continue
        const target = resolveSpecifier(file, specifier)
        if (!target) continue
        const rec = forbiddenTarget(target, root)
        if (!rec) continue
        const entry = `${relFile} -> ${rec}`
        if (seen.has(entry)) continue
        seen.add(entry)
        violations.push(entry)
      }
    }
  }
  return violations.sort()
}

export function evaluateAppImportBoundary(violations, allowlist) {
  const allowed = new Set(allowlist?.violations ?? [])
  const found = new Set(violations)
  const newViolations = violations.filter((entry) => !allowed.has(entry))
  const staleAllowlistEntries = [...allowed].filter((entry) => !found.has(entry)).sort()
  return { ok: newViolations.length === 0 && staleAllowlistEntries.length === 0, newViolations, staleAllowlistEntries }
}

async function main() {
  const args = process.argv.slice(2)
  const flagValue = (flag) => {
    const index = args.indexOf(flag)
    return index >= 0 ? args[index + 1] : undefined
  }
  const strict = args.includes('--strict')
  const json = args.includes('--json')
  const allowlistPath = flagValue('--allowlist') ?? 'scripts/app-import-boundary-allowlist.json'
  const writeAllowlist = flagValue('--write-allowlist')

  const violations = scanAppImportBoundary()

  if (writeAllowlist) {
    const payload = { schema: 1, violations }
    writeFileSync(resolve(repoRoot, writeAllowlist), `${JSON.stringify(payload, null, 2)}\n`)
    process.stdout.write(`Wrote ${violations.length} entries to ${writeAllowlist}\n`)
    return
  }

  const allowlist = strict
    ? { violations: [] }
    : JSON.parse(readFileSync(resolve(repoRoot, allowlistPath), 'utf8'))
  const evaluation = evaluateAppImportBoundary(violations, allowlist)

  if (json) {
    process.stdout.write(`${JSON.stringify({ violations, evaluation }, null, 2)}\n`)
  } else if (!evaluation.ok) {
    console.error('App import boundary check FAILED:')
    console.error(JSON.stringify(evaluation, null, 2))
  } else {
    console.log(`App import boundary OK (violations=${violations.length}, allowlisted=${allowlist.violations.length})`)
  }

  if (!evaluation.ok) process.exit(1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}