import { constants } from 'node:fs'
import { access, lstat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { DependencySkip, missing, record } from './dependency-files'
import { UnsafeDependencyTreeError } from './dependency-tree'

function packagePath(file: unknown): string {
  if (typeof file !== 'string' || file.length > 2048 || file.includes('\\') || file.includes('\0'))
    throw new DependencySkip('unsupported')
  const path = file.replace(/^(?:\.\/)+/, '')
  if (path.split('/').some(part => !part || part === '.' || part === '..' || part === 'node_modules'))
    throw new DependencySkip('unsupported')
  return path
}

export function commands(name: string, bin: unknown): Map<string, string> {
  const result = new Map<string, string>()
  if (bin === undefined) return result
  const entries = typeof bin === 'string' ? { [basename(name)]: bin } : record(bin)
  for (const [command, file] of Object.entries(entries)) {
    if (!/^[\w~+-][\w.~+-]{0,254}$/.test(command)) throw new DependencySkip('unsupported')
    result.set(command, packagePath(file))
  }
  return result
}

async function localEntry(path: string) {
  const info = await lstat(path).catch(error => { if (!missing(error)) throw error })
  if (info?.isSymbolicLink()) throw new UnsafeDependencyTreeError()
  return info
}

async function insidePackage(directory: string, script: string) {
  let path = directory
  const parts = script.split('/')
  const name = parts.pop()!
  for (const part of parts) {
    path = join(path, part)
    if (!(await localEntry(path))?.isDirectory()) throw new DependencySkip('mismatch')
  }
  return join(path, name)
}

export async function verifyScript(directory: string, script: string) {
  const path = await insidePackage(directory, script)
  if (!(await localEntry(path))?.isFile()) throw new DependencySkip('mismatch')
  await access(path, constants.X_OK).catch(() => { throw new DependencySkip('mismatch') })
}

// Check explicit files without importing packages or running a project loader.
// Only main has extension and directory-index fallbacks. Packages that provide
// just types or exported subpaths can explicitly disable the main entry.
export async function verifyPackageEntries(directory: string, pkg: Record<string, unknown>) {
  const entries = [pkg.main, pkg.module]
  if (typeof pkg.exports === 'string') entries.push(pkg.exports)
  else if (pkg.exports && typeof pkg.exports === 'object' && !Array.isArray(pkg.exports)) {
    for (const [key, value] of Object.entries(record(pkg.exports))) {
      if (typeof value === 'string' && (key === '.' || key.startsWith('./')) &&
          !key.includes('*') && !key.endsWith('/')) entries.push(value)
    }
  }
  if (entries.length > 1024) throw new DependencySkip('unsupported')
  for (const [index, name] of entries.entries()) {
    if (name === undefined || name === '' || name === false) continue
    const path = await insidePackage(directory, packagePath(name))
    const entry = await localEntry(path)
    if (entry?.isFile()) continue
    if (index !== 0) throw new DependencySkip('mismatch')
    const base = entry?.isDirectory() ? join(path, 'index') : path
    let found = false
    for (const ext of ['.js', '.json', '.node']) {
      if ((await localEntry(base + ext))?.isFile()) { found = true; break }
    }
    if (!found) throw new DependencySkip('mismatch')
  }
}
