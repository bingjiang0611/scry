import type Database from 'better-sqlite3'
import { restartBackgroundNoteKey } from './restart-background-note'

type SqliteDb = Database.Database

/**
 * G5: the process that was watching a background task ended before the task reported. Nothing will
 * wake this conversation, so the next turn is told in the same one-shot place as a restart note —
 * otherwise the agent keeps believing the work it left running is still on its way.
 */
export const PROVIDER_BACKGROUND_LOSS_PREFIX = '（会话结束提示）'

export interface ProviderBackgroundLoss {
  provider: string
  /** The Provider's own session id, which is what the note's owner can be resolved from. */
  nativeSessionId: string
  taskIds: readonly string[]
  reason: string
}

const REASON_TEXT: Record<string, string> = {
  idle: '空闲释放',
  error: '进程退出',
  shutdown: '宿主关闭',
  replaced: '被新会话替换',
  background_expired: '后台保留到期'
}

export function renderProviderBackgroundLossNote(loss: ProviderBackgroundLoss): string {
  const listed = loss.taskIds.length > 0 ? ` ${loss.taskIds.join('、')}` : ''
  const why = REASON_TEXT[loss.reason] ?? loss.reason
  return `${PROVIDER_BACKGROUND_LOSS_PREFIX}Provider 进程已结束（${why}），它原本在等的后台任务${listed} 不会再返回结果。请先核验产出或文件，不要当成已完成，也不要直接重试写入。`
}

/**
 * The conversation a Provider session belongs to. The handoff cursor is the only production table
 * keyed by the native identity, and it names the session it was handed to. W34: the cursor is now
 * per binding, so the same Provider and native id can legitimately own more than one row. More than
 * one row is ambiguous ownership, and an ambiguous owner writes no note rather than guessing.
 */
export function providerSessionOwner(db: SqliteDb, provider: string, nativeSessionId: string): string | undefined {
  const rows = db.prepare(
    `SELECT session_key AS sessionKey FROM orch_handoff_cursor
      WHERE provider = ? AND native_session_id = ?
      LIMIT 2`
  ).all(provider, nativeSessionId) as Array<{ sessionKey: string | null }>
  if (rows.length !== 1) return undefined
  return rows[0].sessionKey ?? undefined
}

/**
 * Writes the note once per loss. A second loss before the next turn replaces the first: the agent
 * needs the current list, not a growing pile of stale ones.
 */
export function storeProviderBackgroundLossNote(db: SqliteDb, loss: ProviderBackgroundLoss): boolean {
  if (loss.taskIds.length === 0) return false
  const sessionKey = providerSessionOwner(db, loss.provider, loss.nativeSessionId)
  if (!sessionKey) return false
  db.prepare(
    `INSERT INTO orch_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`
  ).run(restartBackgroundNoteKey(sessionKey), renderProviderBackgroundLossNote(loss))
  return true
}