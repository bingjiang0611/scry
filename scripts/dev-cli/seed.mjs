import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathIsWithin, readDaemonHolder, resolveSafeUserDataPath, resolveWritableTarget } from './db.mjs'
import { DevCliError, EXIT_CONFLICT, EXIT_GUARDRAIL } from './protocol.mjs'
import { assertWritableTarget, withInstanceLock, writeAtomicJson } from './registry.mjs'
import { readRegularFile, sha256, writePrivateFile } from './state.mjs'

const epoch = 1_700_000_000_000
export const seedPresets = Object.freeze(['git-workspace', 'multi-turn-history', 'legacy-catalog', 'pi-native-v3', 'pending-outbox', 'large-history'])
/** @typedef {import('./db.mjs').Target} Target */

/** @param {string} value */
function fixtureUuid(value) {
  const hash = sha256(value)
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

/** @param {string} root @param {string} rel */
function seedPath(root, rel) {
  const path = resolveSafeUserDataPath(root, rel)
  if (path !== join(realpathSync(root), rel)) throw new DevCliError('Seed path is an alias', { code: 'unsafe_seed_path', exitCode: EXIT_GUARDRAIL })
  assertWritableTarget(path)
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  return path
}

/** @param {string} path @param {Record<string, unknown>} item @param {string} key */
function updateCatalog(path, item, key) {
  const previous = existsSync(path) ? JSON.parse(readRegularFile(path).toString('utf8')) : []
  if (!Array.isArray(previous)) throw new DevCliError('Catalog is not an array', { code: 'invalid_catalog' })
  writeAtomicJson(path, [...previous.filter(row => row?.[key] !== item[key]), item])
}

/** @param {string} cwd @param {string[]} args */
function git(cwd, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const run = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgSign=false', ...args], {
    cwd, env: { ...env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', timeout: 10_000
  })
  if (run.status !== 0) throw new DevCliError('Could not seed Git workspace', { code: 'seed_git_failed', details: run.error?.message ?? run.stderr })
}

/** @param {string} cwd */
function seedGit(cwd) {
  const marker = seedPath(cwd, '.scry-dev-git-fixture')
  if (existsSync(marker)) return
  const gitDir = join(cwd, '.git')
  const tracked = seedPath(cwd, 'scry-fixture.txt')
  const untracked = seedPath(cwd, 'scry-fixture-untracked.txt')
  if ([gitDir, tracked, untracked].some(path => lstatSync(path, { throwIfNoEntry: false }))) {
    throw new DevCliError('Git fixture needs a fresh workspace', { code: 'seed_workspace_in_use', exitCode: EXIT_CONFLICT })
  }
  /** @type {string[]} */
  const created = []
  /** @param {string} path @param {string} text */
  const create = (path, text) => {
    const fd = openSync(path, 'wx', 0o600)
    created.push(path)
    try { writeFileSync(fd, text) } finally { closeSync(fd) }
  }
  try {
    mkdirSync(gitDir, { mode: 0o700 })
    created.push(gitDir)
    git(cwd, ['init', '--template='])
    create(tracked, 'Fixture baseline\n')
    git(cwd, ['add', '--', 'scry-fixture.txt'])
    git(cwd, ['-c', 'user.name=Scry Dev Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Fixture baseline'])
    writePrivateFile(tracked, 'Fixture baseline\nA tracked edit\n')
    create(untracked, 'An untracked file\n')
    create(marker, 'scry-dev fixture\n')
  } catch (error) {
    for (const path of created.reverse()) rmSync(path, { recursive: path === gitDir, force: true })
    throw error
  }
}

/** @param {Target} target @param {string} cwd @param {string} label @param {number} count @param {number} bodyBytes */
function seedHistory(target, cwd, label, count, bodyBytes) {
  const userData = target.userDataDir
  const sessionId = fixtureUuid(`${target.id}:${label}:session`)
  const conversationId = fixtureUuid(`${target.id}:${label}:conversation`)
  const bindingId = fixtureUuid(`${target.id}:${label}:binding`)
  const providerId = 'codex'
  const turns = Array.from({ length: count }, (_, i) => {
    const runId = `${sessionId}:${i + 1}`
    const ts = epoch + i
    const userText = `Fixture question ${i + 1}`
    const item = { id: `${runId}:text`, runId, ts: new Date(ts).toISOString(), kind: 'model', stage: 'text', text: `Fixture answer ${i + 1}\n${'x'.repeat(bodyBytes)}` }
    const archived = { runId, userText, ts, done: true, agentProfileId: null, items: [item] }
    const dir = `trace-archive-turns-v1/${providerId}/cwd-${sha256(cwd)}/sid-${sha256(sessionId)}`
    writeAtomicJson(seedPath(userData, `${dir}/turn-${sha256(`run\0${runId}`)}.json`), {
      version: 3, cwd, sessionId, externalSessionId: sessionId, providerId, runtimeProvider: 'codex_cli', turns: [archived]
    })
    return { runId, ordinal: i + 1, bindingId, origin: 'imported', archive: { sessionId },
      items: [{ runId, itemId: 'user', contentHash: sha256(userText) }, { runId, itemId: 'assistant', contentHash: sha256(item.text) }], nativeItems: [] }
  })
  writeAtomicJson(seedPath(userData, `conversations/${conversationId}.json`), {
    version: 1, id: conversationId, cwd, revision: count, title: label,
    bindings: [{ id: bindingId, providerId, continuationKey: 'codex-default', nativeSessionId: sessionId }], turns
  })
  updateCatalog(seedPath(userData, 'app-sessions.json'), {
    sessionId, externalSessionId: sessionId, runId: turns.at(-1).runId, cwd, providerId, runtimeProvider: 'codex_cli', preview: label, ts: epoch + count - 1
  }, 'sessionId')
  return { sessionId, conversationId, runId: turns.at(-1).runId, turns: count }
}

/** @param {Target} target @param {string} cwd */
function seedPi(target, cwd) {
  const home = target.record?.homeDir
  if (typeof home !== 'string' || !pathIsWithin(realpathSync(home), target.root) || realpathSync(home) === target.root) {
    throw new DevCliError('pi-native-v3 needs an isolated instance HOME (--home empty or staged)', { code: 'seed_requires_isolated_home', exitCode: EXIT_GUARDRAIL })
  }
  const sessionId = fixtureUuid(`${target.id}:pi-native-v3`)
  const timestamp = new Date(epoch).toISOString()
  const directory = `.pi/agent/sessions/--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`
  const path = seedPath(home, `${directory}/${timestamp.replace(/[:.]/g, '-')}_${sessionId}.jsonl`)
  const entries = [
    { type: 'session', version: 3, id: sessionId, timestamp, cwd },
    { type: 'message', timestamp, id: 'abc01234', parentId: null, message: { role: 'user', content: 'Fixture Pi question', timestamp: epoch } },
    { type: 'message', timestamp, id: 'abc01235', parentId: 'abc01234', message: { role: 'assistant', content: [{ type: 'text', text: 'Fixture Pi response' }], stopReason: 'stop', timestamp: epoch } }
  ]
  writePrivateFile(path, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`)
  updateCatalog(seedPath(target.userDataDir, 'app-sessions.json'), {
    sessionId, externalSessionId: sessionId, cwd, providerId: 'pi', runtimeProvider: 'pi_rpc', preview: 'Fixture Pi question', ts: epoch
  }, 'sessionId')
  return { path, sessionId }
}

/** @param {import('./db.mjs').TargetOptions & {preset: string, args?: {turns?: number, bodyBytes?: number}}} options */
export function seedInstance(options) {
  const target = resolveWritableTarget(options)
  return withInstanceLock(target.repoRoot, target.id, () => seedLockedInstance(target, options))
}

/** Called only while holding the instance lock. The initial launch has not spawned anything yet.
 * @param {import('./db.mjs').Target} target @param {{preset: string, args?: {turns?: number, bodyBytes?: number}}} options @param {boolean} [initialLaunch]
 */
export function seedLockedInstance(target, { preset, args = {} }, initialLaunch = false) {
  if (!seedPresets.includes(preset)) throw new DevCliError('Unknown seed preset', { code: 'invalid_seed_preset', details: { presets: seedPresets } })
  const workspace = target.record?.workspaceDir ?? target.record?.workspace
  if (typeof workspace !== 'string' || !pathIsWithin(realpathSync(workspace), target.root) || realpathSync(workspace) === target.root) {
    throw new DevCliError('Seed requires an isolated workspace', { code: 'seed_requires_isolated_workspace', exitCode: EXIT_GUARDRAIL })
  }
  const cwd = realpathSync(workspace)
  const state = initialLaunch ? 'starting' : 'stopped'
  if (target.record?.state !== state || readDaemonHolder(target).verdict !== 'no-lock' || existsSync(resolveSafeUserDataPath(target.userDataDir, 'scry-userdata.lock'))) {
    throw new DevCliError('Seed requires a stopped instance without lock holders', { code: 'seed_instance_running', exitCode: EXIT_CONFLICT })
  }
  const data = (() => {
    switch (preset) {
      case 'git-workspace': seedGit(cwd); return { cwd }
      case 'multi-turn-history':
      case 'large-history': {
        const count = args.turns ?? (preset === 'large-history' ? 500 : 3)
        const bodyBytes = args.bodyBytes ?? (preset === 'large-history' ? 4096 : 0)
        if (!Number.isSafeInteger(count) || count < 1 || count > 5000 || !Number.isSafeInteger(bodyBytes) || bodyBytes < 0 || count * bodyBytes > 32 * 1024 * 1024) {
          throw new DevCliError('Seed exceeds fixture budget', { code: 'invalid_seed_size' })
        }
        return seedHistory(target, cwd, `${preset}-${count}-${bodyBytes}`, count, bodyBytes)
      }
      case 'legacy-catalog': {
        const sessionId = fixtureUuid(`${target.id}:legacy`)
        updateCatalog(seedPath(target.userDataDir, 'app-sessions.json'), { sessionId, cwd, preview: 'Legacy catalog without provider identity', ts: epoch }, 'sessionId')
        return { sessionId }
      }
      case 'pi-native-v3': return seedPi(target, cwd)
      case 'pending-outbox': {
        const runId = `fixture-outbox-${target.id}`
        const path = seedPath(target.userDataDir, `db-turn-outbox/${sha256(runId)}.json`)
        writeAtomicJson(path, { runId, cwd, providerId: 'codex', runtimeProvider: 'codex_cli', userText: 'Fixture awaiting SQLite replay', items: [
          { id: `${runId}:text`, runId, ts: new Date(epoch).toISOString(), kind: 'model', stage: 'text', text: 'Fixture reply' }
        ] })
        return { runId, path }
      }
      default: throw new DevCliError('Unknown seed preset', { code: 'invalid_seed_preset' })
    }
  })()
  updateCatalog(seedPath(target.userDataDir, 'projects.json'), { cwd, lastOpenedAt: epoch }, 'cwd')
  return { preset, ...data }
}
