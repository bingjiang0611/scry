#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, symlinkSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

const MANAGED_HOOKS = ['pre-commit', 'pre-merge-commit']

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim()
}

const root = git('rev-parse', '--show-toplevel')
const sources = MANAGED_HOOKS.map((name) => {
  const source = join(root, '.githooks', name)
  if (!existsSync(source)) throw new Error(`Missing repository hook: ${source}`)
  return [name, source]
})
const destination = git('rev-parse', '--path-format=absolute', '--git-path', 'scry-hooks')
const config = spawnSync('git', ['config', '--path', '--get', 'core.hooksPath'], { encoding: 'utf8' })
if (config.error) throw config.error
if (config.status !== 0 && config.status !== 1) throw new Error(config.stderr)
const configured = config.stdout.trim()
const previous = configured
  ? (isAbsolute(configured) ? configured : resolve(root, configured))
  : git('rev-parse', '--path-format=absolute', '--git-path', 'hooks')

function entryExists(path) {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

if (previous !== destination) {
  for (const [name] of sources) {
    if (entryExists(join(previous, name))) {
      throw new Error(`Existing ${name} hook at ${previous}; integrate it explicitly before installing Scry's hook.`)
    }
  }
  // Do not replace global hooks or disable other hooks (e.g. the user's pre-push).
  // Links retain their original executable and arguments. New upstream hooks
  // require reinstalling after restoring the previous core.hooksPath.
  mkdirSync(destination)
  if (existsSync(previous)) {
    for (const name of readdirSync(previous)) {
      symlinkSync(join(previous, name), join(destination, name))
    }
  }
  for (const [name, source] of sources) {
    symlinkSync(source, join(destination, name))
  }
  git('config', '--local', 'core.hooksPath', destination)
} else {
  for (const [name, source] of sources) {
    const target = join(destination, name)
    if (!entryExists(target)) {
      symlinkSync(source, target)
    } else if (!existsSync(target) || realpathSync(target) !== realpathSync(source)) {
      throw new Error(`Unexpected ${name} hook at ${destination}; refusing to replace it.`)
    }
  }
}
console.log(`Scry git hooks (${MANAGED_HOOKS.join(', ')}) installed at ${destination}; existing hooks preserved.`)
