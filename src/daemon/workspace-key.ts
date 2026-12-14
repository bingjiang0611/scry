import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'

/**
 * Project key for a session cwd. Two sessions share a workspace when their canonical cwd is equal,
 * and every managed worktree of one project shares the key of its common git dir.
 */
export function workspaceKeyForCwd(cwd: string | null): string {
  if (!cwd) return ''
  let canonical: string
  try {
    canonical = realpathSync(cwd)
  } catch {
    canonical = cwd
  }
  const commonDir = gitCommonDir(canonical)
  return commonDir ? `git:${commonDir}` : `dir:${canonical}`
}

function gitCommonDir(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5_000
    }).trim()
    return out ? realpathOrSelf(out) : null
  } catch {
    return null
  }
}

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}
