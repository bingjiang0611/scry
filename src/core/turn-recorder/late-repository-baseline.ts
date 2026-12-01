import { realpath } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { TraceEvent, TurnDiffSnapshot } from '../../shared/trace.js'
import { editedAbsolutePaths } from './session-capture-discovery.js'

function contains(root: string, file: string): boolean {
  const rel = relative(root, file)
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

export async function qualifyRepositoryDiffBaselines(
  workspace: string,
  diffs: TurnDiffSnapshot[],
  events: TraceEvent[],
  lateBaselineRoots: ReadonlySet<string> = new Set()
): Promise<{ diffs: TurnDiffSnapshot[]; hasLateCapturedBaseline: boolean }> {
  const captured = diffs.filter(diff => diff.status === 'captured' && diff.repoRoot &&
    Number.isFinite(Date.parse(diff.beforeAt)))
  if (!captured.length) return { diffs, hasLateCapturedBaseline: false }
  const lateEmpty = new Set<TurnDiffSnapshot>()
  const lateCaptured = new Set<TurnDiffSnapshot>()
  if (lateBaselineRoots.size > 0) {
    for (const diff of captured) {
      const requested = diff.requestedRoot ? await realpath(diff.requestedRoot).catch(() => resolve(diff.requestedRoot!)) : undefined
      const repo = diff.repoRoot ? await realpath(diff.repoRoot).catch(() => resolve(diff.repoRoot!)) : undefined
      if ((requested && lateBaselineRoots.has(requested)) || (repo && lateBaselineRoots.has(repo))) {
        if (!diff.files.length) lateEmpty.add(diff)
        else lateCaptured.add(diff)
      }
    }
  }
  const empty = captured.filter(diff => !diff.files.length && !lateEmpty.has(diff))
  const parents = new Map<string, Promise<string | undefined>>()
  for (const event of events) {
    if (!empty.length) break
    if (event.kind !== 'tool' || event.stage === 'tool_result') continue
    const at = Date.parse(event.ts)
    if (!Number.isFinite(at) || !empty.some(diff => !lateEmpty.has(diff) && at < Date.parse(diff.beforeAt))) continue
    const paths = event.filePath && (event.fileOp === 'edit' || event.fileOp === 'write') ? [event.filePath] : []
    if (/^(?:apply_patch|edit|write|multiedit)$/i.test(event.tool ?? '')) {
      paths.push(...editedAbsolutePaths({ tool_input: event.input }))
    }
    for (const path of new Set(paths)) {
      const absolute = resolve(workspace, path)
      const parent = dirname(absolute)
      let identity = parents.get(parent)
      if (!identity) {
        identity = realpath(parent).catch(() => undefined)
        parents.set(parent, identity)
      }
      const canonical = await identity
      const owner = diffs.filter(diff => diff.repoRoot && (canonical
        ? (canonical === diff.repoRoot || contains(diff.repoRoot, canonical))
        : contains(diff.repoRoot, absolute)))
        .sort((a, b) => b.repoRoot!.length - a.repoRoot!.length)[0]
      if (owner && empty.includes(owner) && at < Date.parse(owner.beforeAt)) lateEmpty.add(owner)
    }
  }
  const next = diffs.map(diff =>
    lateEmpty.has(diff) ? { ...diff, status: 'unavailable' as const, reason: 'baseline_after_write' as const } : diff
  )
  return { diffs: next, hasLateCapturedBaseline: lateCaptured.size > 0 }
}

/** An empty comparison against a baseline taken after the write began cannot prove no change. */
export async function qualifyEmptyRepositoryDiffs(
  workspace: string, diffs: TurnDiffSnapshot[], events: TraceEvent[]
): Promise<TurnDiffSnapshot[]> {
  return (await qualifyRepositoryDiffBaselines(workspace, diffs, events)).diffs
}
