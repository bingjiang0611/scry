import { constants } from 'node:fs'
import { access, lstat, open, opendir, readlink } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { DependencySkip, localBytes, missing } from './dependency-files'
import { UnsafeDependencyTreeError } from './dependency-tree'

export interface PnpmShim {
  path: string
  before: string
  after: string
}

const maxScript = 64 * 1024

// pnpm 9 writes absolute search paths into its generated POSIX shims.
// Change only those paths, retaining the original invocation and arguments.
function portableShim(script: string, root: string, bin: string) {
  const prefix = '$basedir/' + relative(bin, root)
  return script.split('\n').map(line => {
    if (!/^\s*export NODE_PATH=/.test(line)) return line
    const match = /^(\s*export NODE_PATH=")([^"]*)"$/.exec(line)
    if (!match) throw new DependencySkip('unsupported')
    const paths = match[2].split(':').map(path => {
      if (path === '$NODE_PATH') return path
      const start = prefix + '/.pnpm/'
      const value = path.startsWith(root + '/.pnpm/') ? prefix + path.slice(root.length) : path
      if (!value.startsWith(start) || value.slice(start.length).split('/').some(s => !s || s === '..' || /[\\$\x60]/.test(s)))
        throw new DependencySkip('unsupported')
      return value
    })
    return match[1] + paths.join(':') + '"'
  }).join('\n')
}

export async function verifyPnpmCommands(
  root: string, modules: string, allowed: Map<string, string[]>
): Promise<PnpmShim[]> {
  const bin = join(modules, '.bin')
  const stat = await lstat(bin).catch(error => { if (!missing(error)) throw error })
  if (!stat && !allowed.size) return []
  if (!stat?.isDirectory()) throw new DependencySkip('mismatch')
  const updates: PnpmShim[] = []
  const seen = new Set<string>()
  let bytes = 0
  for await (const entry of await opendir(bin)) {
    const file = join(bin, entry.name)
    const targets = allowed.get(entry.name)
    if (!targets) throw new DependencySkip('mismatch')
    seen.add(entry.name)
    if (entry.isSymbolicLink()) {
      if (!targets.includes(await readlink(file))) throw new DependencySkip('mismatch')
      continue
    }
    const body = await localBytes(file, maxScript)
    if (!body || !entry.isFile()) throw new DependencySkip('mismatch')
    bytes += body.length
    if (bytes > 8 * 1024 * 1024) throw new DependencySkip('unsupported')
    await access(file, constants.X_OK).catch(() => { throw new DependencySkip('mismatch') })
    const before = new TextDecoder('utf-8', { fatal: true }).decode(body)
    const invocations = before.split('\n').filter(line => /^\s*exec /.test(line))
    if (!before.startsWith('#!/bin/sh\n') || !invocations.length ||
        !targets.some(target => invocations.every(line => line.includes('"$basedir/' + target + '"'))))
      throw new DependencySkip('mismatch')
    const after = portableShim(before, root, bin)
    if (after.includes(root + '/')) throw new DependencySkip('unsupported')
    if (after !== before) updates.push({ path: relative(root, file), before, after })
  }
  if (modules === root && seen.size !== allowed.size) throw new DependencySkip('mismatch')
  return updates
}

export async function relocatePnpmCommands(copy: string, updates: PnpmShim[]): Promise<void> {
  for (const { path: entry, before, after } of updates) {
    const path = join(copy, entry)
    if ((await localBytes(path, maxScript))?.toString() !== before) throw new DependencySkip('mismatch')
    const file = await open(path, constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile() || info.nlink !== 1) throw new UnsafeDependencyTreeError()
      await file.truncate(0)
      await file.writeFile(after)
    } finally { await file.close() }
  }
}
