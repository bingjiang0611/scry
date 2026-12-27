import { createHash } from 'node:crypto'
import { accessSync, closeSync, constants, lstatSync, openSync, readSync, readdirSync, readlinkSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { DevCliError, EXIT_ENV_NOT_READY, EXIT_GUARDRAIL } from './protocol.mjs'

export const unsafe = () => new DevCliError('Dependencies must be a self-contained directory with only internal relative links.', {
  code: 'deps_unsafe_tree', exitCode: EXIT_GUARDRAIL
})

/** @param {string} modules */
export function checkTools(modules) {
  const tools = { vitest: 'vitest', 'electron-vite': 'electron-vite', tsc: 'typescript', electron: 'electron' }
  for (const [bin, pkg] of Object.entries(tools)) {
    try {
      const executable = realpathSync(join(modules, '.bin', bin))
      if (!executable.startsWith(join(modules, pkg) + sep) || !lstatSync(executable).isFile()) throw unsafe()
      accessSync(executable, constants.X_OK)
    } catch {
      throw new DevCliError('Missing or invalid local executable: ' + bin, {
        code: 'deps_tool_missing', exitCode: EXIT_ENV_NOT_READY, hint: 'Check the npm install log and the local command links.'
      })
    }
  }
}

/** Hash the staged tree before executing anything from a restored copy.
 * @param {string} root */
export function fingerprint(root) {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw unsafe()
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(512 * 1024)
  /** @param {string} dir */
  function visit(dir) {
    for (const name of readdirSync(join(root, dir)).sort()) {
      const file = join(dir, name)
      const path = join(root, file)
      const info = lstatSync(path)
      if (info.isSymbolicLink()) {
        const link = readlinkSync(path)
        if (isAbsolute(link) || !resolve(dirname(path), link).startsWith(root + sep)) throw unsafe()
        let resolved
        try { resolved = realpathSync(path) } catch { throw unsafe() }
        if (!resolved.startsWith(root + sep)) throw unsafe()
        hash.update(JSON.stringify(['link', file, link]))
      } else if (info.isDirectory()) {
        hash.update(JSON.stringify(['dir', file, info.mode]))
        visit(file)
      } else if (info.isFile()) {
        hash.update(JSON.stringify(['file', file, info.mode, info.size]))
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          let n
          while ((n = readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, n))
        } finally { closeSync(fd) }
      } else throw unsafe()
    }
  }
  visit('')
  return hash.digest('hex')
}
