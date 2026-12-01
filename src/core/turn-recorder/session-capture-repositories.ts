import { realpath } from 'node:fs/promises'
import { readJson, writeJsonAtomic } from './io.js'
import { beginGitTurnDiff } from './git-capture.js'
import { recorderOpenPath, recorderStatePath, type RecorderOpenTurnState, type RecorderSessionState } from './runtime-state.js'
import { segmentCaptureDir } from './recorder-segment-diff.js'
import type { RecorderEnablement } from './config.js'
import { TURN_DIFF_BEGIN_DEADLINE_MS } from './git-command.js'

export const CAPTURE_REPOSITORY_LIMIT = 32
export const HOOK_PREWRITE_BASELINE_DEADLINE_MS = 1_500
export const MAX_DYNAMIC_REPOSITORIES_PER_TURN = 8

export interface AttachCaptureBaselineOptions {
  deadlineMs?: number
  maxNewRepositories?: number
  lateBaseline?: boolean
}

export async function updateCaptureRepositories(
  root: string,
  roots: string[]
): Promise<string[]> {
  const statePath = recorderStatePath(root)
  const session = await readJson<RecorderSessionState>(statePath)
  if (!session) return []
  const known = session.captureRepositories ?? []
  const added = roots.filter((item) => !known.includes(item))
  if (added.length === 0) return []
  const merged = [...known, ...added].slice(0, CAPTURE_REPOSITORY_LIMIT)
  await writeJsonAtomic(statePath, { ...session, captureRepositories: merged }, { sync: false })
  return merged.slice(known.length)
}

export async function attachCaptureBaseline(
  enablement: Extract<RecorderEnablement, { enabled: true }>,
  open: RecorderOpenTurnState,
  repositories: string[],
  sessionRoot: string,
  options: AttachCaptureBaselineOptions = {}
): Promise<Array<{ repository: string; capture: import('./git-capture.js').GitTurnDiffCapture }>> {
  const remaining = Math.max(0, CAPTURE_REPOSITORY_LIMIT - open.captures.length)
  const limit = options.maxNewRepositories !== undefined
    ? Math.min(remaining, Math.max(0, options.maxNewRepositories))
    : remaining
  if (limit === 0) return []
  const known = new Set(open.captures.map(item => item.repository))
  let newRepositories = repositories.filter(repository => !known.has(repository))
  if (newRepositories.length) {
    const canonical = new Set<string>()
    for (const item of open.captures) {
      canonical.add(await realpath(item.repository).catch(() => item.repository))
      if (item.capture.repoRoot && (!item.capture.scope || item.capture.scope === '.')) {
        canonical.add(await realpath(item.capture.repoRoot).catch(() => item.capture.repoRoot!))
      }
    }
    const identities = await Promise.all(newRepositories.map(path => realpath(path).catch(() => path)))
    newRepositories = newRepositories.filter((_, index) => {
      const identity = identities[index]
      if (canonical.has(identity)) return false
      canonical.add(identity)
      return true
    })
  }
  newRepositories = newRepositories.slice(0, limit)
  if (newRepositories.length === 0) return []
  const captureDir = segmentCaptureDir(sessionRoot, open.generation)
  const deadlineMs = options.deadlineMs ?? TURN_DIFF_BEGIN_DEADLINE_MS
  const additions = await Promise.all(newRepositories.map(async (repository) => {
    const capture = await beginGitTurnDiff(repository, deadlineMs, captureDir, [enablement.dataRoot])
    return {
      repository,
      capture: options.lateBaseline ? { ...capture, lateBaseline: true } : capture
    }
  }))
  if (additions.length === 0) return []
  open.captures = [...open.captures, ...additions]
  await writeJsonAtomic(recorderOpenPath(sessionRoot), open, { sync: false })
  return additions
}
