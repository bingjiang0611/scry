import type Database from 'better-sqlite3'

// better-sqlite3 compiles SQL on every prepare(). Projection applies one event at a time, so a
// legacy import of thousands of runs recompiled the same few dozen statements for each event.
// Statements are reused per connection; only constant SQL text may be passed here, never SQL
// with interpolated values, or the cache would grow with the data. A statement that callers
// iterate() must not come from here: an open iterator keeps it busy for every other caller.
const caches = new WeakMap<Database.Database, Map<string, Database.Statement>>()

export function cachedStatement(db: Database.Database, sql: string): Database.Statement {
  let cache = caches.get(db)
  if (!cache) caches.set(db, cache = new Map())
  let statement = cache.get(sql)
  if (!statement) cache.set(sql, statement = db.prepare(sql))
  return statement
}
