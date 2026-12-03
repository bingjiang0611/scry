import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// What the known consumers of the published package rely on (trade-telemetry's uploader and hooks,
// CodeLens). Each check runs the consumer's own form against the installed tarball, so moving
// files inside the package cannot break a consumer without failing here first.
// Source: docs/plans/remote-runtime-v2/P11-recorder-standalone.md section 3.

const CONSUMER_MODULE = `
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
const require = createRequire(import.meta.url)
const name = process.argv[2]
const dataRoot = process.argv[3]
const packageJson = require.resolve(name + '/package.json')
const environmentModule = require.resolve(name + '/dist/core/turn-recorder/commit-environment.js')
const reader = await import(environmentModule)
const missing = await reader.recordUploadEnvironment(dataRoot, 'missing-record', {})
await reader.persistUploadEnvironment(dataRoot, 'saved-record', { SCRY_TURN_UPLOAD_ENABLED: '0' })
const saved = await reader.recordUploadEnvironment(dataRoot, 'saved-record', {})
process.stdout.write(JSON.stringify({
  version: require(packageJson).version,
  entrypoint: join(dirname(packageJson), 'dist', 'cli', 'scry.js'),
  environmentModule,
  readerType: typeof reader.recordUploadEnvironment,
  missing,
  uploadEnabled: saved.SCRY_TURN_UPLOAD_ENABLED
}))
`

function execute(file, args, options) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 60_000, ...options })
  assert.equal(result.error, undefined, `${file} ${args.join(' ')} did not run: ${result.error?.message}`)
  return result
}

function json(result, label) {
  try {
    return JSON.parse(result.stdout)
  } catch {
    assert.fail(`${label} must print JSON on stdout (exit ${result.status}): ${result.stdout.slice(0, 200)}${result.stderr.slice(0, 200)}`)
  }
}

/**
 * @param {{ installRoot: string, installedRoot: string, packageName: string, version: string, temporaryRoot: string, recordedWorkspace: string }} input
 * `recordedWorkspace` is a workspace that already holds committed records and has no running daemon.
 */
export function assertConsumerContract({ installRoot, installedRoot, packageName, version, temporaryRoot, recordedWorkspace }) {
  const consumer = join(installRoot, 'consumer.mjs')
  const dataRoot = join(temporaryRoot, 'consumer-data')
  mkdirSync(dataRoot)
  writeFileSync(consumer, CONSUMER_MODULE)
  const resolved = execute(process.execPath, [consumer, packageName, dataRoot], { cwd: installRoot })
  assert.equal(resolved.status, 0, `consumer deep imports must resolve: ${resolved.stderr}`)
  const view = JSON.parse(resolved.stdout)
  assert.equal(view.version, version, 'package.json must resolve by package name and carry the version')
  assert.equal(view.entrypoint, join(installedRoot, 'dist', 'cli', 'scry.js'), 'the CLI entry point must stay at dist/cli/scry.js')
  assert.equal(view.environmentModule, join(installedRoot, 'dist', 'core', 'turn-recorder', 'commit-environment.js'))
  assert.equal(view.readerType, 'function', 'commit-environment.js must export recordUploadEnvironment')
  assert.deepEqual(view.missing, {}, 'a record with no saved environment returns the caller environment unchanged')
  assert.equal(view.uploadEnabled, '0', 'a saved upload opt-out must be readable through recordUploadEnvironment')

  const cli = (args, options = {}) => execute(process.execPath, [view.entrypoint, ...args], { cwd: installRoot, ...options })

  const printed = cli(['version'])
  assert.equal(printed.status, 0, printed.stderr)
  assert.equal(printed.stdout.trim(), version, '`scry version` run by file path must print the package version')

  const workspace = join(temporaryRoot, 'consumer-workspace')
  mkdirSync(workspace)
  assert.equal(execute('git', ['init', '-q'], { cwd: workspace }).status, 0)

  const before = cli(['status', '--workspace', workspace])
  assert.equal(before.status, 2, `status of a workspace without a recorder must exit 2: ${before.stderr}`)
  assert.equal(json(before, 'status (exit 2)').recorder.enabled, false)

  const init = cli(['init', '--workspace', workspace, '--providers', 'claude', '--json'], { cwd: workspace })
  assert.equal(init.status, 0, init.stderr)
  const initialized = json(init, 'init --json')
  assert.equal(typeof initialized.workspace, 'string')
  assert.ok(Array.isArray(initialized.providers) && initialized.providers.includes('claude'))
  assert.equal(initialized.doctor.healthy, true)

  const after = cli(['status', '--workspace', workspace])
  assert.equal(after.status, 3, `status of an initialized workspace that is not capturing must exit 3: ${after.stderr}`)
  const report = json(after, 'status (exit 3)')
  assert.equal(report.recorder.enabled, true)
  assert.ok(Array.isArray(report.providers))

  const exported = cli(['turns', 'export', '--workspace', recordedWorkspace])
  assert.equal(exported.status, 0, exported.stderr)
  assert.equal(typeof json(exported, 'turns export'), 'object')

  for (const root of [workspace, recordedWorkspace]) {
    const stopped = cli(['recorder', 'stop', '--workspace', root])
    assert.equal(stopped.status, 0, `recorder stop must succeed with no daemon running: ${stopped.stderr}`)
  }

  return { paths: 'stable', commands: 'stable' }
}
