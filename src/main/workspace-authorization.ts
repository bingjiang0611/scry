import { statSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, sep } from 'node:path'

export function canonicalExistingDirectory(cwd: string): string {
  if (!isAbsolute(cwd) || cwd.length > 4_096) throw new Error('无效的工作目录')
  const canonical = realpathSync(cwd)
  if (!statSync(canonical).isDirectory()) throw new Error('工作目录不存在或不是文件夹')
  return canonical
}

/** For history and selection only: absence is not a workspace grant. */
export function knownProjectDirectoryIfPresent(resolveDirectory: (cwd: string) => string, cwd: string): string | null {
  try {
    return resolveDirectory(cwd)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function knownProjectDirectory(
  cwd: string, candidates: Iterable<string>, isPreparedWorktree?: (canonical: string) => boolean
): string {
  const canonical = canonicalExistingDirectory(cwd)
  const known = [...candidates].some((candidate) => {
    try { return canonicalExistingDirectory(candidate) === canonical } catch { return false }
  })
  // A prepare journal grants only its own canonical target, never a path prefix.
  if (!known && !isPreparedWorktree?.(canonical)) throw new Error('工作目录尚未通过 Scry 目录选择器授权')
  return canonical
}

// Remote folder browsing may narrow an already authorized project to any real
// descendant directory. Canonicalizing both sides before the relative-path
// check prevents `..` and symlink escapes from widening the original grant.
export function knownProjectDescendantDirectory(cwd: string, candidates: Iterable<string>): string {
  const canonical = canonicalExistingDirectory(cwd)
  const authorized = [...candidates].some((candidate) => {
    try {
      const root = canonicalExistingDirectory(candidate)
      const child = relative(root, canonical)
      return child === '' || (child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child))
    } catch { return false }
  })
  if (!authorized) throw new Error('工作目录不在 Scry 已授权项目内')
  return canonical
}

export function authorizedWorkspaceRequest<T extends { cwd: string }>(currentCwd: string | undefined, request: T): T {
  if (!request || typeof request.cwd !== 'string' || !currentCwd) throw new Error('未授权工作区文件访问')
  const requested = canonicalExistingDirectory(request.cwd)
  const current = canonicalExistingDirectory(currentCwd)
  if (requested !== current) throw new Error('工作区请求与当前授权目录不一致')
  return { ...request, cwd: current }
}
