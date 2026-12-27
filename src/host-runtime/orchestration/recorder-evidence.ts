import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative } from 'node:path'
import type Database from 'better-sqlite3'
import type { EventSink } from './event-sink'
import type { RecorderTerminalEvidence } from './recovery'

const require = createRequire(import.meta.url)

function ownedCwdKey(cwd: string): string {
  if (cwd === '') return 'unbound'
  if (!isAbsolute(cwd)) return ''
  return `cwd-${createHash('sha256').update(cwd).digest('hex')}`
}

function turnFileNameForRun(runId: string): string {
  const hash = createHash('sha256').update(`run\0${runId}`).digest('hex')
  return `turn-${hash}.json`
}

interface ArchiveTurnFile {
  turns?: Array<{
    runId?: string
    done?: boolean
    status?: string
    error?: string
    completedAt?: string
    ts?: number
    items?: unknown[]
    turnEvidence?: {
      assistant?: {
        status?: string
        quality?: string
        value?: { text?: unknown }
      }
    }
  }>
}

interface ArchiveTerminalEvidence {
  evidence: RecorderTerminalEvidence
  assistantText?: string
  backgroundArchive?: { path: string; runId: string }
}

function archivedAssistantText(turn: NonNullable<ArchiveTurnFile['turns']>[number]): string | undefined {
  const assistant = turn.turnEvidence?.assistant
  if (assistant?.status !== 'available' || assistant.quality !== 'exact') return undefined
  // Only the aggregated assistant answer is content: tool results and hidden spans stay out.
  return typeof assistant.value?.text === 'string' && assistant.value.text.length > 0
    ? assistant.value.text
    : undefined
}

function parseArchiveTurnEvidence(
  userDataDir: string,
  filePath: string,
  fileName: string,
  runId: string
): ArchiveTerminalEvidence | undefined {
  try {
    const stat = lstatSync(filePath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024) return undefined
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as ArchiveTurnFile
    const turn = parsed?.turns?.find((candidate) => candidate?.runId === runId)
    if (!turn || turn.done !== true) return undefined
    if (turn.status === 'interrupted') return undefined
    const parsedCompleted = turn.completedAt ? Date.parse(turn.completedAt) : Number.NaN
    const settledAt = Number.isFinite(parsedCompleted)
      ? parsedCompleted
      : typeof turn.ts === 'number' && Number.isFinite(turn.ts)
        ? turn.ts
        : Date.now()
    const isFailed = turn.status === 'error' || turn.status === 'failed' || Boolean(turn.error)
    const assistantText = archivedAssistantText(turn)
    const path = relative(userDataDir, filePath)
    const hasBackground = Array.isArray(turn.items) && turn.items.some(item =>
      item && typeof item === 'object' &&
      ('backgroundWork' in item || ('stage' in item && item.stage === 'runtime:background_unresolved')))
    return {
      evidence: {
        outcome: isFailed ? 'failed' : 'settled',
        settledAt,
        ...(isFailed && turn.error ? { reason: turn.error } : {}),
        contentRef: path,
        evidence: [`trace-archive:${fileName}`]
      },
      ...(assistantText ? { assistantText } : {}),
      ...(hasBackground ? { backgroundArchive: { path, runId } } : {})
    }
  } catch {
    return undefined
  }
}

function findTurnFileByMetadataSidecar(
  userDataDir: string,
  provider: string,
  cwdName: string,
  sidName: string,
  sidDir: string,
  runId: string
): ArchiveTerminalEvidence | undefined {
  const metaDir = join(userDataDir, 'trace-archive-metadata-v1', provider, cwdName, sidName)
  if (!existsSync(metaDir)) return undefined
  try {
    for (const sidecarEntry of readdirSync(metaDir, { withFileTypes: true })) {
      if (!sidecarEntry.isFile() || !sidecarEntry.name.endsWith('.meta-v1.json')) continue
      const sidecarPath = join(metaDir, sidecarEntry.name)
      try {
        const stat = lstatSync(sidecarPath)
        if (!stat.isFile() || stat.isSymbolicLink()) continue
        const sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8')) as { runId?: unknown; file?: unknown }
        if (sidecar.runId !== runId || typeof sidecar.file !== 'string' || !/^turn-[a-f0-9]{64}\.json$/.test(sidecar.file)) continue
        const found = parseArchiveTurnEvidence(userDataDir, join(sidDir, sidecar.file), sidecar.file, runId)
        if (found) return found
      } catch {
        // A sidecar being replaced or unreadable must not hide another matching turn.
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

function findInTraceArchive(
  userDataDir: string,
  runId: string,
  hint: { provider: string | null; cwd: string | null }
): ArchiveTerminalEvidence | undefined {
  const root = join(userDataDir, 'trace-archive-turns-v1')
  if (!existsSync(root)) return undefined
  const fileName = turnFileNameForRun(runId)

  const searchCwdDir = (provider: string, cwdName: string): ArchiveTerminalEvidence | undefined => {
    const cwdDir = join(root, provider, cwdName)
    try {
      if (!lstatSync(cwdDir).isDirectory()) return undefined
      for (const sidEntry of readdirSync(cwdDir, { withFileTypes: true })) {
        if (!sidEntry.isDirectory() || sidEntry.isSymbolicLink()) continue
        const sidDir = join(cwdDir, sidEntry.name)
        const candidate = join(sidDir, fileName)
        if (existsSync(candidate)) {
          const found = parseArchiveTurnEvidence(userDataDir, candidate, fileName, runId)
          if (found) return found
        }
        // Published archives are keyed by provider turn id when the Provider reports one, so the
        // run-id file name is not enough; the metadata sidecar maps runId back to the segment file.
        const viaMetadata = findTurnFileByMetadataSidecar(userDataDir, provider, cwdName, sidEntry.name, sidDir, runId)
        if (viaMetadata) return viaMetadata
      }
    } catch {
      return undefined
    }
    return undefined
  }

  if (hint.provider && hint.cwd) {
    const key = ownedCwdKey(hint.cwd)
    if (key) {
      const direct = searchCwdDir(hint.provider, key)
      if (direct) return direct
    }
  }

  try {
    for (const providerEntry of readdirSync(root, { withFileTypes: true })) {
      if (!providerEntry.isDirectory() || providerEntry.isSymbolicLink()) continue
      const providerDir = join(root, providerEntry.name)
      for (const cwdEntry of readdirSync(providerDir, { withFileTypes: true })) {
        if (!cwdEntry.isDirectory() || cwdEntry.isSymbolicLink()) continue
        const found = searchCwdDir(providerEntry.name, cwdEntry.name)
        if (found) return found
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

function findInScryDbSpans(userDataDir: string, runId: string): RecorderTerminalEvidence | undefined {
  const dbPath = join(userDataDir, 'scry.db')
  if (!existsSync(dbPath)) return undefined
  let db: Database.Database | undefined
  try {
    const BetterSqlite3 = require('better-sqlite3') as typeof import('better-sqlite3')
    db = new BetterSqlite3(dbPath, { readonly: true, fileMustExist: true })
    const row = db
      .prepare(
        "SELECT id, ts_end, ts_start, is_error FROM spans WHERE run_id = ? AND kind = 'harness' AND stage = 'result' ORDER BY ts_end DESC LIMIT 1"
      )
      .get(runId) as { id: string; ts_end: number | null; ts_start: number | null; is_error: number | null } | undefined
    if (!row) return undefined
    const settledAt = Number(row.ts_end ?? row.ts_start ?? Date.now())
    return {
      outcome: row.is_error ? 'failed' : 'settled',
      settledAt: Number.isFinite(settledAt) ? settledAt : Date.now(),
      evidence: [`scry-db:span:${row.id}`]
    }
  } catch {
    return undefined
  } finally {
    try {
      db?.close()
    } catch {
    }
  }
}

export function createRecorderEvidenceFinder(
  userDataDir: string,
  sink: EventSink
): (runId: string) => RecorderTerminalEvidence | undefined {
  return (runId: string) => {
    // The terminal settlement retries this lookup on a timer, so it outlives a shutdown. A closed
    // projection cannot have the run and will never gain evidence: answer "not yet" instead of
    // letting the closed handle throw from a timer nobody can catch.
    if (!sink.handle.db.open) return undefined
    const run = sink.getRun(runId)
    const candidates = [run?.appRunId, runId].filter(
      (candidate, index, all): candidate is string =>
        typeof candidate === 'string' && candidate.length > 0 && all.indexOf(candidate) === index
    )
    for (const candidate of candidates) {
      const found = findInTraceArchive(userDataDir, candidate, {
        provider: run?.provider ?? null,
        cwd: run?.cwd ?? null
      })
      if (!found) continue
      if (!found.assistantText) return found.evidence
      try {
        // The assistant text becomes a PreparedBody so session.read uses the same body store as prompts.
        const body = sink.bodyStore.prepareBody(found.assistantText)
        // Background work can settle after the reply. Retain the exact segment
        // that supplied it so a status check can reread just that turn.
        return { ...found.evidence, contentRef: JSON.stringify({ ...body, backgroundArchive: found.backgroundArchive }) }
      } catch {
        return found.evidence
      }
    }
    return findInScryDbSpans(userDataDir, runId)
  }
}
