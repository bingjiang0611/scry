import type Database from 'better-sqlite3'
import type { PreparedBody } from '../../../host-runtime/orchestration/types'
import {
  parseItemId,
  type SessionListPage,
  type SessionListQuery,
  type SessionListRow,
  type SessionReadItemRow,
  type SessionReadPage,
  type SessionToolSource,
  type SessionView,
  type SessionWaitState
} from './session'

/**
 * The read side of the session group: one SQLite snapshot per call.
 *
 * The tools never touch the workspace filesystem and never ask a Provider anything, so a slow or
 * dead session cannot make `read` block. Full turn transcripts stay where the recorder put them;
 * this source reports the projection text (preview, plus a body the orchestration store owns) and
 * says so through `textTruncated` instead of inventing content it did not read.
 */
export interface SessionSourceBodies {
  readBody(ref: PreparedBody): Buffer
}

export interface SessionSourceCommit {
  commitSeq(): number
  waitForWake(timeoutMs: number, signal?: AbortSignal): Promise<void>
}

export interface SessionSourceOptions {
  db: Database.Database
  commit: SessionSourceCommit
  bodies?: SessionSourceBodies
}

interface TurnRow {
  session_key: string
  ordinal: number
  run_id: string
  delivery: string
  outcome: string | null
  user_text_preview: string | null
  content_ref: string | null
  run_body: string | null
  rev_seq: number
  author: string
  origin: string | null
}

interface RunRow {
  run_id: string
  intent_seq: number
  origin: string
  owner_actor: string
  lifecycle: string
  prompt_preview: string | null
  body: string | null
  rev_seq: number
}

function authorOf(value: string): SessionReadItemRow['author'] {
  return value === 'user' || value === 'agent' || value === 'system' ? value : 'unavailable'
}

function originOf(value: string | null): SessionReadItemRow['origin'] {
  return value === 'local' || value === 'remote' || value === 'system' || value === 'agent' ? value : 'local'
}

function ownerAuthor(owner: string): SessionReadItemRow['author'] {
  if (owner.startsWith('agent:')) return 'agent'
  if (owner.startsWith('user:')) return 'user'
  return owner.startsWith('effect:') ? 'system' : 'unavailable'
}

function bodyText(raw: string | null, bodies: SessionSourceBodies | undefined): string {
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw) as Partial<PreparedBody>
    if (bodies && parsed && typeof parsed.sha256 === 'string' && typeof parsed.storage === 'string') {
      return bodies.readBody(parsed as PreparedBody).toString('utf8')
    }
  } catch {
    // `content_ref` may be a plain recorder path; a path is not readable content.
  }
  return ''
}

export function encodeListCursor(ts: number, sessionKey: string): string {
  return Buffer.from(`${ts}:${sessionKey}`, 'utf8').toString('base64url')
}

export function decodeListCursor(cursor: string): { ts: number; sessionKey: string } | undefined {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8')
    const separator = raw.indexOf(':')
    if (separator <= 0) return undefined
    const ts = Number(raw.slice(0, separator))
    const sessionKey = raw.slice(separator + 1)
    if (!Number.isSafeInteger(ts) || sessionKey.length === 0) return undefined
    return { ts, sessionKey }
  } catch {
    return undefined
  }
}

export function createSessionToolSource(options: SessionSourceOptions): SessionToolSource {
  const { db, bodies } = options

  const listStatement = (scope: 'workspace' | 'all', frame: string): string => {
    const where = ['s.archived_at IS NULL', scope === 'workspace' ? frame : '1 = 1']
    return `FROM orch_p_session s WHERE ${where.join(' AND ')}`
  }

  function callerContext(callerSessionKey: string): { cwd: string | null; root: string | null } {
    const row = db
      .prepare('SELECT cwd, root_session_key FROM orch_p_session WHERE session_key = ?')
      .get(callerSessionKey) as { cwd: string | null; root_session_key: string | null } | undefined
    return { cwd: row?.cwd ?? null, root: row?.root_session_key ?? null }
  }

  function workspaceFrame(callerSessionKey: string): {
    params: { caller: string; cwd: string | null; root: string | null }
    where: string
  } {
    const { cwd, root } = callerContext(callerSessionKey)
    return {
      params: { caller: callerSessionKey, cwd, root },
      where: '(s.session_key = @caller OR (@cwd IS NOT NULL AND s.cwd = @cwd) OR (@root IS NOT NULL AND s.root_session_key = @root))'
    }
  }

  function inWorkspace(sessionKey: string, callerSessionKey: string): boolean {
    const frame = workspaceFrame(callerSessionKey)
    return (
      db
        .prepare(
          `SELECT 1 AS visible FROM orch_p_session s
            WHERE s.session_key = @sessionKey AND s.archived_at IS NULL AND ${frame.where}`
        )
        .get({ ...frame.params, sessionKey }) !== undefined
    )
  }

  function listSessions(query: SessionListQuery): SessionListPage {
    const frame = workspaceFrame(query.callerSessionKey)
    const params: Record<string, unknown> = { ...frame.params }
    let base = listStatement(query.scope, frame.where)
    if (query.provider !== undefined) {
      base += ' AND s.provider = @provider'
      params.provider = query.provider
    }
    if (query.titleContains !== undefined) {
      base += " AND s.title LIKE @title ESCAPE '\\'"
      params.title = `%${query.titleContains.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    }
    if (query.status.length > 0) {
      const clauses: string[] = []
      query.status.forEach((status, index) => {
        if (status === 'idle') {
          clauses.push('s.active_run_id IS NULL')
          return
        }
        const key = `status${index}`
        clauses.push(`EXISTS (SELECT 1 FROM orch_p_run r WHERE r.run_id = s.active_run_id AND r.lifecycle = @${key})`)
        params[key] = status
      })
      base += ` AND (${clauses.join(' OR ')})`
    }
    const total = (db.prepare(`SELECT COUNT(*) AS total ${base}`).get(params) as { total: number }).total
    const cursor = query.cursor === undefined ? undefined : decodeListCursor(query.cursor)
    if (query.cursor !== undefined && !cursor) return { sessions: [], nextCursor: null, total }
    let paged = base
    if (cursor) {
      paged += ' AND (s.ts < @cursorTs OR (s.ts = @cursorTs AND s.session_key > @cursorKey))'
      params.cursorTs = cursor.ts
      params.cursorKey = cursor.sessionKey
    }
    const rows = db
      .prepare(
        `SELECT s.session_key, s.title, s.provider, s.profile, s.cwd, s.active_run_id, s.last_run_outcome,
                s.pending_questions, s.rev_seq, s.ts ${paged} ORDER BY s.ts DESC, s.session_key ASC LIMIT @fetch`
      )
      .all({ ...params, fetch: query.limit + 1 }) as {
      session_key: string
      title: string | null
      provider: string | null
      profile: string | null
      cwd: string | null
      active_run_id: string | null
      last_run_outcome: string | null
      pending_questions: number
      rev_seq: number
      ts: number
    }[]
    const page = rows.slice(0, query.limit)
    const last = page[page.length - 1]
    const sessions: SessionListRow[] = page.map((row) => ({
      sessionKey: row.session_key,
      title: row.title,
      provider: row.provider,
      profile: row.profile,
      cwd: row.cwd,
      activeRunId: row.active_run_id,
      lastRunOutcome: row.last_run_outcome,
      pendingQuestions: row.pending_questions,
      revSeq: row.rev_seq
    }))
    return {
      sessions,
      nextCursor: rows.length > query.limit && last ? encodeListCursor(last.ts, last.session_key) : null,
      total
    }
  }

  function sessionRow(sessionKey: string):
    | { session_key: string; title: string | null; provider: string | null; profile: string | null; cwd: string | null; active_run_id: string | null; revoked?: undefined }
    | undefined {
    return db
      .prepare(
        'SELECT session_key, title, provider, profile, cwd, active_run_id FROM orch_p_session WHERE session_key = ? AND archived_at IS NULL'
      )
      .get(sessionKey) as
      | { session_key: string; title: string | null; provider: string | null; profile: string | null; cwd: string | null; active_run_id: string | null }
      | undefined
  }

  function turnItem(row: TurnRow): SessionReadItemRow {
    const prompt = bodyText(row.run_body, bodies) || (row.user_text_preview ?? '')
    const reply = bodyText(row.content_ref, bodies)
    const text = reply ? (prompt ? `${prompt}\n\n${reply}` : reply) : prompt
    return {
      sessionKey: row.session_key,
      seq: row.rev_seq,
      ordinal: row.ordinal,
      author: authorOf(row.author),
      origin: originOf(row.origin),
      delivery: row.delivery,
      outcome: row.outcome,
      text
    }
  }

  function runItem(row: RunRow): SessionReadItemRow {
    const text = bodyText(row.body, bodies) || (row.prompt_preview ?? '')
    return {
      sessionKey: '',
      seq: row.rev_seq,
      ordinal: row.intent_seq,
      author: ownerAuthor(row.owner_actor),
      origin: originOf(row.origin),
      delivery: row.lifecycle,
      outcome: null,
      text
    }
  }

  function readSession(query: {
    callerSessionKey: string
    sessionKey: string
    view: SessionView
    afterSeq?: number
    beforeSeq?: number
    limit: number
    maxCharsPerItem: number
  }): SessionReadPage | undefined {
    if (!inWorkspace(query.sessionKey, query.callerSessionKey)) return undefined
    const session = sessionRow(query.sessionKey)
    if (!session) return undefined
    const backwards = query.beforeSeq !== undefined
    const order = backwards ? 'DESC' : 'ASC'
    const filters: string[] = []
    const params: Record<string, unknown> = { sessionKey: query.sessionKey, fetch: query.limit + 1 }
    if (query.afterSeq !== undefined) {
      filters.push('rev_seq > @afterSeq')
      params.afterSeq = query.afterSeq
    }
    if (query.beforeSeq !== undefined) {
      filters.push('rev_seq < @beforeSeq')
      params.beforeSeq = query.beforeSeq
    }
    const where = filters.length > 0 ? ` AND ${filters.join(' AND ')}` : ''
    let items: SessionReadItemRow[]
    if (query.view === 'turns') {
      const rows = db
        .prepare(
          `SELECT t.session_key, t.ordinal, t.run_id, t.delivery, t.outcome, t.user_text_preview, t.content_ref,
                  t.rev_seq, t.author, r.origin, r.body AS run_body
             FROM orch_p_turn t LEFT JOIN orch_p_run r ON r.run_id = t.run_id
            WHERE t.session_key = @sessionKey AND t.discarded_at IS NULL${where.replace(/rev_seq/g, 't.rev_seq')}
            ORDER BY t.rev_seq ${order} LIMIT @fetch`
        )
        .all(params) as TurnRow[]
      const page = rows.slice(0, query.limit)
      items = (backwards ? page.reverse() : page).map(turnItem)
      return finish(session, items, rows.length > query.limit)
    }
    const rows = db
      .prepare(
        `SELECT run_id, intent_seq, origin, owner_actor, lifecycle, prompt_preview, body, rev_seq
           FROM orch_p_run WHERE session_key = @sessionKey${where}
          ORDER BY rev_seq ${order} LIMIT @fetch`
      )
      .all(params) as RunRow[]
    const page = rows.slice(0, query.limit)
    items = (backwards ? page.reverse() : page).map((row) => ({ ...runItem(row), sessionKey: query.sessionKey }))
    return finish(session, items, rows.length > query.limit)
  }

  function finish(
    session: NonNullable<ReturnType<typeof sessionRow>>,
    items: SessionReadItemRow[],
    hasMore: boolean
  ): SessionReadPage {
    const last = items[items.length - 1]
    return {
      session: {
        sessionKey: session.session_key,
        title: session.title,
        provider: session.provider,
        profile: session.profile,
        cwd: session.cwd,
        activeRunId: session.active_run_id,
        status: session.active_run_id === null ? 'idle' : 'running'
      },
      items,
      nextSeq: last ? last.seq : null,
      hasMore
    }
  }

  function readItem(query: { callerSessionKey: string; sessionKey: string; itemId: string; limit: number }): SessionReadItemRow | undefined {
    if (!inWorkspace(query.sessionKey, query.callerSessionKey)) return undefined
    const seq = parseItemId(query.itemId, query.sessionKey)
    if (seq === undefined) return undefined
    const sessionKey = query.sessionKey
    const turn = db
      .prepare(
        `SELECT t.session_key, t.ordinal, t.run_id, t.delivery, t.outcome, t.user_text_preview, t.content_ref,
                t.rev_seq, t.author, r.origin, r.body AS run_body
           FROM orch_p_turn t LEFT JOIN orch_p_run r ON r.run_id = t.run_id
          WHERE t.session_key = ? AND t.rev_seq = ? AND t.discarded_at IS NULL`
      )
      .get(sessionKey, seq) as TurnRow | undefined
    if (turn) return turnItem(turn)
    const run = db
      .prepare(
        `SELECT run_id, intent_seq, origin, owner_actor, lifecycle, prompt_preview, body, rev_seq
           FROM orch_p_run WHERE session_key = ? AND rev_seq = ?`
      )
      .get(sessionKey, seq) as RunRow | undefined
    return run ? { ...runItem(run), sessionKey } : undefined
  }

  function readState(sessionKey: string, callerSessionKey?: string): SessionWaitState | undefined {
    if (callerSessionKey !== undefined && !inWorkspace(sessionKey, callerSessionKey)) return undefined
    const row = db
      .prepare(
        `SELECT s.session_key, s.active_run_id, s.pending_questions, s.rev_seq AS session_rev,
                r.run_id, r.lifecycle, r.rev_seq AS run_rev
           FROM orch_p_session s LEFT JOIN orch_p_run r ON r.run_id = s.active_run_id
          WHERE s.session_key = ? AND s.archived_at IS NULL`
      )
      .get(sessionKey) as
      | {
          session_key: string
          active_run_id: string | null
          pending_questions: number
          session_rev: number
          run_id: string | null
          lifecycle: string | null
          run_rev: number | null
        }
      | undefined
    if (!row) return undefined
    const lifecycle = row.lifecycle ?? 'idle'
    return {
      sessionKey: row.session_key,
      runId: row.run_id,
      state: lifecycle,
      lifecycle,
      seq: Math.max(row.session_rev, row.run_rev ?? 0),
      activeRunId: row.active_run_id,
      pendingQuestions: row.pending_questions
    }
  }

  return {
    listSessions,
    readSession,
    readItem,
    readState,
    commitSeq: () => options.commit.commitSeq(),
    waitForChange: (timeoutMs, signal) => options.commit.waitForWake(timeoutMs, signal)
  }
}
