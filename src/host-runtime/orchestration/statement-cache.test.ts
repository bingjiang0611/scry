import Database from 'better-sqlite3'
import { afterEach, expect, it } from 'vitest'
import { cachedStatement } from './statement-cache'

const open: Database.Database[] = []
afterEach(() => { for (const db of open.splice(0)) db.close() })
const memory = (): Database.Database => {
  const db = new Database(':memory:')
  open.push(db)
  db.exec('CREATE TABLE t (k TEXT PRIMARY KEY, v INTEGER)')
  return db
}

it('compiles each SQL text once per connection and keeps statements per connection', () => {
  const a = memory()
  const b = memory()
  const insert = 'INSERT INTO t (k, v) VALUES (?, ?)'
  expect(cachedStatement(a, insert)).toBe(cachedStatement(a, insert))
  expect(cachedStatement(b, insert)).not.toBe(cachedStatement(a, insert))
  cachedStatement(a, insert).run('x', 1)
  cachedStatement(a, insert).run('y', 2)
  expect(cachedStatement(a, 'SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 2 })
  expect(cachedStatement(b, 'SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 0 })
})

it('still runs a cached statement after a schema change on the same connection', () => {
  const db = memory()
  const select = 'SELECT k FROM t ORDER BY k'
  expect(cachedStatement(db, select).all()).toEqual([])
  db.exec("ALTER TABLE t ADD COLUMN note TEXT; INSERT INTO t (k, v) VALUES ('z', 3)")
  expect(cachedStatement(db, select).all()).toEqual([{ k: 'z' }])
})
