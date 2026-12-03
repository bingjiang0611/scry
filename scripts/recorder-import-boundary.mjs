#!/usr/bin/env node
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { basename, dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Recorder-owned source roots: the mirror image of `app-import-boundary.mjs`. */
export const RECORDER_DIRS = ['src/cli', 'src/core/turn-recorder']

/** Roots a recorder file may import by relative path. */
export const ALLOWED_ROOTS = [...RECORDER_DIRS, 'packages/turn-recorder-cli']

/** Scripts that move to the recorder repository with the CLI. */
export const RECORDER_SCRIPT_RE =
  /^(?:recorder-|cli-|git-turn-diff-|workspace-numstat-bench|publish-cli-internal|measure-recorder-cold-window|replay-qoder-stop-samples)(?!.*import-boundary)/

/** Packages that tests, benches and fixtures may import; production recorder code has no npm dependency. */
export const TEST_ONLY_PACKAGES = ['vitest', 'esbuild']

const SOURCE_EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']
const TEST_FILE_RE = /(?:\.(?:test|bench|measure)\.[cm]?[jt]sx?$|\.measurement\.test\.ts$|test-fixture\.ts$|-harness\.ts$|-fixtures?\.[cm]?[jt]s$|\/recorder-tests\/|\/test-support\/)/

const IMPORT_RE =
  /(?:^|[^.\w])(?:import|export)\s[^;'"]*?from\s*['"]([^'"]+)['"]|(?:^|[^.\w])import\s*['"]([^'"]+)['"]|\bimport\s*\(\s*[`'"]([^`'"]+)[`'"]\s*\)|\bimport\s+[\w$]+\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)|\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g

const DIST_PATH_RE = /['"`]([^'"`\s]*\bdist\/(?:shared|main)\/[^'"`\s]+)['"`]/g

function normalize(p) {
  return p.split(sep).join('/')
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

function recorderScripts(root) {
  let entries
  try {
    entries = readdirSync(resolve(root, 'scripts'), { withFileTypes: true })
  } catch {
    return []
  }
  return entries
    .filter((entry) => entry.isFile() && RECORDER_SCRIPT_RE.test(entry.name) && SOURCE_EXTS.some((ext) => entry.name.endsWith(ext)))
    .map((entry) => resolve(root, 'scripts', entry.name))
}

const ESM_TO_SOURCE = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'], '.jsx': ['.tsx'] }

function sourceVariants(base) {
  const written = base.match(/\.[cm]?jsx?$/)?.[0]
  const rewrites = written ? (ESM_TO_SOURCE[written] ?? []).map((ext) => base.slice(0, -written.length) + ext) : []
  return [base, ...rewrites, ...SOURCE_EXTS.map((ext) => base + ext), ...SOURCE_EXTS.map((ext) => resolve(base, `index${ext}`))]
}

function resolveRelative(fromFile, specifier) {
  const base = resolve(dirname(fromFile), specifier)
  for (const candidate of sourceVariants(base)) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      continue
    }
  }
  return base
}

function insideAllowedRoot(rel) {
  return ALLOWED_ROOTS.some((allowed) => rel === allowed || rel.startsWith(`${allowed}/`)) ||
    (rel.startsWith('scripts/') && !rel.slice('scripts/'.length).includes('/') && RECORDER_SCRIPT_RE.test(basename(rel)))
}

function packageName(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

function isBuiltin(specifier) {
  return specifier.startsWith('node:') || builtinModules.includes(specifier) || builtinModules.includes(packageName(specifier))
}

/**
 * Every recorder-side import that leaves the recorder: a relative import landing outside
 * `ALLOWED_ROOTS`, or an npm package (tests and fixtures may use `TEST_ONLY_PACKAGES`).
 * An entry is `"<recorder file> -> <target file>"` or `"<recorder file> -> npm:<package>"`.
 * A string that names the package's `dist/shared` or `dist/main` (computed imports in scripts)
 * is reported as `"<recorder file> -> dist-path:<literal>"`: those directories move in W24.
 * `scripts/recorder-import-boundary-allowlist.json` holds the coupling that W24 removes; it
 * may only shrink and must be empty under `--strict`.
 */
export function scanRecorderImportBoundary(root = repoRoot, recorderDirs = RECORDER_DIRS) {
  const violations = []
  const files = [...recorderDirs.flatMap((dir) => walk(resolve(root, dir))), ...recorderScripts(root)]
  for (const file of files) {
    const relFile = normalize(relative(root, file))
    const testFile = TEST_FILE_RE.test(relFile)
    const source = readFileSync(file, 'utf8')
    const seen = new Set()
    for (const match of source.matchAll(IMPORT_RE)) {
      const specifier = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]
      if (!specifier || /\s/.test(specifier)) continue
      let target
      if (specifier.startsWith('.')) {
        const rel = normalize(relative(root, resolveRelative(file, specifier)))
        if (insideAllowedRoot(rel)) continue
        target = rel
      } else {
        if (isBuiltin(specifier)) continue
        const name = packageName(specifier)
        if (testFile && TEST_ONLY_PACKAGES.includes(name)) continue
        target = `npm:${name}`
      }
      const entry = `${relFile} -> ${target}`
      if (seen.has(entry)) continue
      seen.add(entry)
      violations.push(entry)
    }
    for (const match of source.matchAll(DIST_PATH_RE)) {
      const entry = `${relFile} -> dist-path:${match[1]}`
      if (seen.has(entry)) continue
      seen.add(entry)
      violations.push(entry)
    }
  }
  return violations.sort()
}

export function evaluateRecorderImportBoundary(violations, allowlist) {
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
  const allowlistPath = flagValue('--allowlist') ?? 'scripts/recorder-import-boundary-allowlist.json'
  const writeAllowlist = flagValue('--write-allowlist')

  const violations = scanRecorderImportBoundary()

  if (writeAllowlist) {
    writeFileSync(resolve(repoRoot, writeAllowlist), `${JSON.stringify({ schema: 1, violations }, null, 2)}\n`)
    process.stdout.write(`Wrote ${violations.length} entries to ${writeAllowlist}\n`)
    return
  }

  const allowlist = strict
    ? { violations: [] }
    : JSON.parse(readFileSync(resolve(repoRoot, allowlistPath), 'utf8'))
  const evaluation = evaluateRecorderImportBoundary(violations, allowlist)

  if (json) {
    process.stdout.write(`${JSON.stringify({ violations, evaluation }, null, 2)}\n`)
  } else if (!evaluation.ok) {
    console.error('Recorder import boundary check FAILED:')
    console.error(JSON.stringify(evaluation, null, 2))
  } else {
    console.log(`Recorder import boundary OK (violations=${violations.length}, allowlisted=${allowlist.violations.length})`)
  }

  if (!evaluation.ok) process.exit(1)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}
