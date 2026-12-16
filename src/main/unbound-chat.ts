import { randomUUID } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { UNBOUND_DIRECTORY_NAME } from '../shared/unbound-chat'

function unboundRoot(userDataDir: string): string {
  return join(realpathSync(userDataDir), 'unbound-chats')
}

function unboundRootOrThrow(userDataDir: string): string {
  const root = unboundRoot(userDataDir)
  try {
    mkdirSync(root, { mode: 0o700 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stat = lstatSync(root)
  // Only this host allocates children here; a substituted symlink would redirect the grant.
  if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(root) !== root) {
    throw new Error('专用对话目录无效')
  }
  if ((stat.mode & 0o777) !== 0o700) chmodSync(root, 0o700)
  return root
}

/** Creates one private conversation directory. The caller stores the returned real path. */
export function createUnboundChatDirectory(userDataDir: string): string {
  const directory = join(unboundRootOrThrow(userDataDir), randomUUID())
  mkdirSync(directory, { mode: 0o700 })
  const stat = lstatSync(directory)
  if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(directory) !== directory) {
    throw new Error('专用对话目录无效')
  }
  if ((stat.mode & 0o777) !== 0o700) chmodSync(directory, 0o700)
  return directory
}

/** Catalog classification is independent of directory availability. Never use it to grant access. */
export function isUnboundChatPath(userDataDir: string, cwd: string): boolean {
  if (!cwd || basename(dirname(cwd)) !== 'unbound-chats' || !UNBOUND_DIRECTORY_NAME.test(basename(cwd))) return false
  return dirname(cwd) === join(userDataDir, 'unbound-chats') || dirname(cwd) === unboundRoot(userDataDir)
}

/**
 * True only for an exact directory this host generates directly under the private root.
 * Display-side sentinels are not accepted; neither are symlink aliases or nested paths.
 */
export function isUnboundChatDirectory(userDataDir: string, cwd: string): boolean {
  try {
    if (!isUnboundChatPath(userDataDir, cwd)) return false
    const root = unboundRoot(userDataDir)
    if (dirname(cwd) !== root) return false
    const rootStat = lstatSync(root)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || realpathSync(root) !== root) return false
    const stat = lstatSync(cwd)
    if (stat.isSymbolicLink() || !stat.isDirectory() || realpathSync(cwd) !== cwd) return false
    return true
  } catch {
    return false
  }
}
