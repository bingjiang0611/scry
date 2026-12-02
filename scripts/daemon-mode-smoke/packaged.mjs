// `--app <executable>` selects the packaged binary (dist/linux-unpacked/scry, or
// Scry.app/Contents/MacOS/Scry). The smoke uses the resolved layout for launch and
// as the reference for packaged process checks. Anything that does not resolve to a packaged
// layout fails here, before an App is launched: a dev Electron, a renamed binary, a
// missing file, or an artifact older than the source.
import { accessSync, constants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { listPackage } from '@electron/asar'
import { electronDevLayout, packagedAppLayout } from '../packaged-app-layout.mjs'
import { packagedArtifactVersion } from '../packaged-artifact-guard.mjs'

// The daemon entries and the workers they load by URL beside them. All four must be
// inside the archive the packaged App runs from.
export const PACKAGED_MAIN_ENTRIES = Object.freeze([
  'daemon.js', 'daemon-supervisor.js', 'terminal-recording-worker.js', 'run-output-file-worker.js'
])

const refused = (reason, detail = {}) => ({ ok: false, reason, ...detail })

/** `--app <path>` and `--log <path>`; an option without its value is an error, not a default. */
export function parseSmokeArguments(argv) {
  const options = { app: undefined, log: undefined }
  for (let index = 0; index < argv.length; index++) {
    const name = argv[index]
    if (name !== '--app' && name !== '--log') return refused('unknown_argument', { argument: name })
    const value = argv[index + 1]
    if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) return refused('argument_value_missing', { argument: name })
    options[name.slice(2)] = value
    index++
  }
  return { ok: true, ...options }
}

export function appPathOfExecutable(executable, platform = process.platform) {
  return platform === 'darwin' ? dirname(dirname(dirname(executable))) : dirname(executable)
}

export function resolvePackagedApp(argument, { platform = process.platform, sourcePackage = resolve('package.json') } = {}) {
  if (typeof argument !== 'string' || argument.length === 0) return refused('app_argument_missing')
  const given = resolve(argument)
  let executable
  try { executable = realpathSync(given) } catch { return refused('app_executable_missing', { given }) }
  if (!statSync(executable).isFile()) return refused('app_executable_not_file', { executable })
  try { accessSync(executable, constants.X_OK) } catch { return refused('app_executable_not_executable', { executable }) }
  let layout
  try { layout = packagedAppLayout(appPathOfExecutable(executable, platform), { platform }) } catch (error) {
    return refused('app_platform_unsupported', { detail: String(error?.message ?? error) })
  }
  // A dev Electron (node_modules/electron/dist/electron) or a copied binary sits in a
  // directory whose layout names a different executable.
  if (layout.executable !== executable) return refused('app_executable_not_packaged_layout', { executable, expected: layout.executable })
  const archive = join(layout.resources, 'app.asar')
  if (!existsSync(archive)) return refused('app_not_packaged', { expected: archive })
  let entries
  try { entries = new Set(listPackage(archive)) } catch (error) { return refused('app_archive_unreadable', { detail: String(error?.message ?? error) }) }
  const missing = PACKAGED_MAIN_ENTRIES.filter((entry) => !entries.has(`/out/main/${entry}`))
  if (missing.length > 0) return refused('app_archive_missing_entries', { missing })
  let artifactVersion
  try { artifactVersion = packagedArtifactVersion(layout.appPath, platform) } catch (error) {
    return refused('app_version_unreadable', { detail: String(error?.message ?? error) })
  }
  const sourceVersion = JSON.parse(readFileSync(sourcePackage, 'utf8')).version
  // An older artifact answers with older envelopes; asserting against it would report a
  // source regression that is really a stale build (see packaged-artifact-guard.mjs).
  if (artifactVersion !== sourceVersion) return refused('app_artifact_stale', { artifactVersion, sourceVersion })
  const resources = realpathSync(layout.resources)
  return {
    ok: true, packaged: true, executable, appPath: layout.appPath, resources, version: artifactVersion,
    // What the App passes the supervisor: app.getAppPath() is the archive, and the
    // supervisor resolves daemon.js beside itself.
    appArchive: join(resources, 'app.asar'),
    entryDirectory: join(resources, 'app.asar', 'out', 'main')
  }
}

export function devTarget(root, platform = process.platform) {
  const executable = realpathSync(resolve(root, electronDevLayout({ platform }).executable))
  return { ok: true, packaged: false, executable, appPath: root, entryDirectory: join(root, 'out', 'main') }
}

const inside = (child, parent) => child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`)

/**
 * P10 §3.4: the packaged App ships no recorder CLI. A packaged artifact that still carries
 * `bin/scry` or `scry-cli/` would keep the removed private-CLI dependency alive, so the
 * smoke refuses it. This does not observe a daemon invocation of any CLI.
 */
export function recorderCliAbsenceEvidence(target) {
  if (!target.packaged) return refused('not_packaged')
  const cli = join(target.resources, 'bin', 'scry')
  const cliPackage = join(target.resources, 'scry-cli')
  if (existsSync(cli)) return refused('recorder_cli_present', { path: cli })
  if (existsSync(cliPackage)) return refused('recorder_cli_package_present', { path: cliPackage })
  return { ok: true, resources: target.resources }
}
