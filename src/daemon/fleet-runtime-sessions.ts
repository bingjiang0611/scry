import { lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, posix, resolve, win32 } from 'node:path'
import { canonicalExistingDirectory, knownProjectDirectoryIfPresent } from '../main/workspace-authorization'
import { isCanonicalRemoteProjectDirectory } from '../main/remote/remote-directory-browser'
import {
  FLEET_SESSION_LIST_DEFAULT_LIMIT,
  FLEET_SESSION_LIST_MAX_LIMIT,
  FLEET_SESSION_READ_DEFAULT_CHARS_PER_ITEM,
  FLEET_SESSION_READ_DEFAULT_LIMIT,
  FLEET_SESSION_READ_MAX_CHARS_PER_ITEM,
  FLEET_SESSION_READ_MAX_LIMIT,
  type FleetRequest,
  type FleetResult,
  type FleetSessionItem
} from '../shared/fleet'
import type { FleetSessionCommitPort } from './fleet-session'
import { FleetSessionError } from './fleet-session'
import { createSessionToolSource, decodeListCursor, encodeListCursor } from './mcp/groups/session-source'
import type { SessionReadItemRow, SessionToolSource } from './mcp/groups/session'
import { parseItemId, sessionItemId, sliceItemText } from './mcp/groups/session-text'
import { SESSION_READ_PAGE_CHARS } from './mcp/groups/session-tool-limits'
import type { PreparedBody, SessionProjectionRow } from '../host-runtime/orchestration/types'

export interface FleetScheduleSessionEntry {
  sessionKey: string
  scheduleId: string
  runId: string
  machineId: string | null
  activeRunId: string | null
  title: string | null
  provider: string | null
  cwd: string | null
  lastRunOutcome: string | null
  pendingQuestions: number
  revSeq: number
  ts: number
}

export interface FleetScheduleSessionSink {
  getSession(sessionKey: string): SessionProjectionRow | undefined
}

export interface FleetScheduleSessionReadDeps {
  machineId: string
  db: Parameters<typeof createSessionToolSource>[0]['db']
  sink: { bodyStore: { readBody(ref: PreparedBody): Buffer } }
  commit: FleetSessionCommitPort
}

export function listFleetScheduleSessions(
  request: Extract<FleetRequest, { op: 'session.list' }>,
  entries: readonly FleetScheduleSessionEntry[],
  sink: FleetScheduleSessionSink,
  machineId: string
): FleetResult<Extract<FleetRequest, { op: 'session.list' }>> {
  const limit = Math.max(1, Math.min(request.limit ?? FLEET_SESSION_LIST_DEFAULT_LIMIT, FLEET_SESSION_LIST_MAX_LIMIT))
  const rows = new Map<string, FleetScheduleSessionEntry>()
  for (const entry of entries) {
    const existing = rows.get(entry.sessionKey)
    if (!existing || entry.ts > existing.ts) rows.set(entry.sessionKey, entry)
  }
  const providerFilter = request.provider
  const statuses = request.status ?? []
  const titleNeedle = request.titleContains?.toLowerCase()
  const cwdFilter = request.cwd === undefined ? undefined : directoryFilter(request.cwd, machineId)
  const visible = [...rows.values()]
    .map((entry) => ({ entry, row: sink.getSession(entry.sessionKey) }))
    .filter(({ entry, row }) => {
      if (row) return row.archivedAt === null
      return entry.machineId !== null && entry.machineId !== machineId
    })
    .map(({ entry, row }) => enrichEntry(entry, row))
    .filter((entry) => {
      if (providerFilter !== undefined && entry.provider !== providerFilter) return false
      if (statuses.length > 0) {
        const state = entry.activeRunId === null ? 'idle' : 'running'
        if (!statuses.includes(state)) return false
      }
      if (titleNeedle !== undefined && !(entry.title ?? '').toLowerCase().includes(titleNeedle)) return false
      return !cwdFilter || cwdFilter(entry)
    })
    .sort((a, b) => b.ts - a.ts || (a.sessionKey < b.sessionKey ? -1 : a.sessionKey > b.sessionKey ? 1 : 0))
  const total = visible.length
  const cursor = request.cursor === undefined ? undefined : decodeListCursor(request.cursor)
  if (request.cursor !== undefined && !cursor) return { sessions: [], nextCursor: null, total }
  const start = cursor
    ? visible.findIndex((row) => row.ts < cursor.ts || (row.ts === cursor.ts && row.sessionKey > cursor.sessionKey))
    : 0
  const page = start === -1 ? [] : visible.slice(start, start + limit)
  const last = page[page.length - 1]
  const hasMore = start !== -1 && start + page.length < visible.length
  return {
    sessions: page.map((entry) => ({
      sessionKey: entry.sessionKey,
      title: entry.title,
      provider: entry.provider,
      profile: null,
      cwd: entry.cwd,
      activeRunId: entry.activeRunId,
      lastRunOutcome: entry.lastRunOutcome,
      pendingQuestions: entry.pendingQuestions,
      revSeq: entry.revSeq,
      machineId: entry.machineId ?? machineId
    })),
    nextCursor: hasMore && last ? encodeListCursor(last.ts, last.sessionKey) : null,
    total
  }
}

function enrichEntry(entry: FleetScheduleSessionEntry, row: SessionProjectionRow | undefined): FleetScheduleSessionEntry {
  if (!row) return entry
  return {
    ...entry,
    title: row.title ?? entry.title,
    provider: row.provider ?? entry.provider,
    cwd: row.cwd,
    activeRunId: row.activeRunId,
    pendingQuestions: row.pendingQuestions,
    revSeq: row.revSeq
  }
}

// Historical workspaces may have been removed. Resolve the existing prefix,
// never treating a dangling link or an unreadable directory as a missing leaf.
function localDirectory(path: string): string | null {
  if (!isAbsolute(path) || path.length > 4096 || path.includes('\0')) return null
  try {
    // A lexical resolve would collapse link/.. before following the link.
    const hasParent = path.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..')
    const existing = (value: string) => canonicalExistingDirectory(hasParent ? realpathSync.native(value) : value)
    let cursor = hasParent ? path : resolve(path)
    const suffix: string[] = []
    for (;;) {
      const directory = knownProjectDirectoryIfPresent(existing, cursor)
      if (directory) return join(directory, ...suffix.reverse())
      const parent = dirname(cursor)
      if (parent === cursor || basename(cursor) === '..' || lstatSync(cursor, { throwIfNoEntry: false })) return null
      suffix.push(basename(cursor))
      cursor = parent
    }
  } catch {
    return null
  }
}

function directoryFilter(root: string, localId: string) {
  const cache = new Map<string, string | null>()
  const local = (path: string) => {
    if (!cache.has(path)) cache.set(path, localDirectory(path))
    return cache.get(path)
  }
  return ({ cwd, machineId }: FleetScheduleSessionEntry): boolean => {
    if (!cwd || cwd.includes('\0') || root.includes('\0')) return false
    if (machineId === null || machineId === localId) {
      const base = local(root)
      const target = base && local(cwd)
      return !!base && !!target && isCanonicalRemoteProjectDirectory(target, [base])
    }
    // Peer paths belong to another filesystem. This is a list filter, not a workspace grant.
    const paths = posix.isAbsolute(root) ? posix : win32
    if (!paths.isAbsolute(root) || !paths.isAbsolute(cwd)) return false
    if (paths === win32 && (paths.parse(root).root.length < 2 || paths.parse(cwd).root.length < 2)) return false
    const child = paths.relative(root, cwd)
    return child !== '..' && !child.startsWith('..' + paths.sep) && !paths.isAbsolute(child)
  }
}

function pageItems(items: readonly SessionReadItemRow[], maxCharsPerItem: number): FleetSessionItem[] {
  let budget = SESSION_READ_PAGE_CHARS
  return items.map((item) => {
    const allowance = Math.max(0, Math.min(maxCharsPerItem, budget))
    const sliced = sliceItemText(item.text, 0, allowance)
    budget -= sliced.text.length
    return {
      itemId: sessionItemId(item.sessionKey, item.seq),
      seq: item.seq,
      ordinal: item.ordinal,
      author: item.author,
      origin: item.origin,
      delivery: item.delivery,
      outcome: item.outcome,
      text: sliced.text,
      textTruncated: sliced.nextTextOffset !== null,
      nextTextOffset: sliced.nextTextOffset
    }
  })
}

export function readFleetScheduleSession(
  request: Extract<FleetRequest, { op: 'session.read' }>,
  deps: FleetScheduleSessionReadDeps
): FleetResult<Extract<FleetRequest, { op: 'session.read' }>> {
  const source: SessionToolSource = createSessionToolSource({
    db: deps.db,
    commit: deps.commit,
    bodies: { readBody: (ref: PreparedBody) => deps.sink.bodyStore.readBody(ref) }
  })
  const limitRaw = request.limit ?? FLEET_SESSION_READ_DEFAULT_LIMIT
  if (!Number.isSafeInteger(limitRaw) || limitRaw < 1 || limitRaw > FLEET_SESSION_READ_MAX_LIMIT) {
    throw new FleetSessionError('invalid_request', 'limit is invalid')
  }
  const maxCharsRaw = request.maxCharsPerItem ?? FLEET_SESSION_READ_DEFAULT_CHARS_PER_ITEM
  if (!Number.isSafeInteger(maxCharsRaw) || maxCharsRaw < 1 || maxCharsRaw > FLEET_SESSION_READ_MAX_CHARS_PER_ITEM) {
    throw new FleetSessionError('invalid_request', 'maxCharsPerItem is invalid')
  }
  const limit = limitRaw
  const maxCharsPerItem = maxCharsRaw
  const target = deps.db
    .prepare('SELECT session_key, title, provider, profile, cwd, active_run_id FROM orch_p_session WHERE session_key = ? AND archived_at IS NULL')
    .get(request.sessionKey) as
    | { session_key: string; title: string | null; provider: string | null; profile: string | null; cwd: string | null; active_run_id: string | null }
    | undefined
  if (!target) throw new FleetSessionError('session_not_found', '目标会话不存在')
  const summary = () => ({
    sessionKey: request.sessionKey,
    title: target.title,
    provider: target.provider,
    profile: target.profile,
    cwd: target.cwd,
    activeRunId: target.active_run_id,
    status: target.active_run_id === null ? 'idle' : 'running',
    machineId: deps.machineId
  })
  if (request.itemId !== undefined) {
    const seq = parseItemId(request.itemId, request.sessionKey)
    if (seq === undefined) throw new FleetSessionError('invalid_request', 'itemId 不属于该会话')
    const item = source.readItem({
      callerSessionKey: request.sessionKey,
      sessionKey: request.sessionKey,
      itemId: request.itemId,
      limit: maxCharsPerItem
    })
    if (!item) throw new FleetSessionError('session_not_found', '该条目已不在快照中')
    const sliced = sliceItemText(item.text, request.textOffset ?? 0, maxCharsPerItem)
    return {
      session: summary(),
      items: [{
        itemId: request.itemId,
        seq: item.seq,
        ordinal: item.ordinal,
        author: item.author,
        origin: item.origin,
        delivery: item.delivery,
        outcome: item.outcome,
        text: sliced.text,
        textTruncated: sliced.nextTextOffset !== null,
        nextTextOffset: sliced.nextTextOffset
      }],
      nextSeq: seq,
      hasMore: sliced.nextTextOffset !== null
    }
  }
  const page = source.readSession({
    callerSessionKey: request.sessionKey,
    sessionKey: request.sessionKey,
    view: request.view ?? 'turns',
    ...(request.afterSeq !== undefined ? { afterSeq: request.afterSeq } : {}),
    ...(request.beforeSeq !== undefined ? { beforeSeq: request.beforeSeq } : {}),
    limit,
    maxCharsPerItem
  })
  if (!page) throw new FleetSessionError('session_not_found', '目标会话不存在')
  return {
    session: { ...page.session, machineId: deps.machineId },
    items: pageItems(page.items, maxCharsPerItem),
    nextSeq: page.nextSeq,
    hasMore: page.hasMore
  }
}
