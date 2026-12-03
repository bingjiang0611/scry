import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { wait } from './workspace-session-ui-run.mjs'

/** Provider invocations recorded by the isolated fixture; steering requests are not new runs. */
export const providerInputs = (path) => existsSync(path)
  ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse).filter(item => item.operation !== 'steer') : []

/**
 * Main-process run row for one run, read from the isolated userData. The App writes it before it
 * starts the Provider, so it is readable while the renderer is paused, and it repeats the catalog
 * cwd the run was admitted for.
 */
export const pendingAppRun = (userDataDir, cwd, runId) => wait(() => {
  const file = join(userDataDir, 'app-sessions.json')
  if (!existsSync(file)) return null
  let list
  try { list = JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
  if (!Array.isArray(list)) return null
  const wanted = [cwd, realpath(cwd)]
  const row = list.find(item => item?.runId === runId && wanted.includes(item.cwd))
  return row ? { runId: row.runId, cwd: row.cwd, projectCwd: row.projectCwd ?? null,
    providerId: row.providerId ?? null, runtimeProvider: row.runtimeProvider ?? null } : null
}, 'App run row for this run in the isolated userData')

/** Both readers bound to one isolated userData: the paused-window row and the settled turn. */
export const appRunEvidence = (userDataDir) => ({
  record: (cwd, runId) => pendingAppRun(userDataDir, cwd, runId),
  archive: (cwd, runId) => appArchiveTurn(userDataDir, cwd, runId)
})

/**
 * App-written trace archive turn for one run, with the cwd the App archived it under. The App owns
 * this copy, not the workspace, and the archived cwd must be the prepared target.
 */
export const appArchiveTurn = (userDataDir, cwd, runId) => wait(() => {
  const turn = findArchiveTurn(userDataDir, runId)
  if (!turn) return null
  assert.ok([cwd, realpath(cwd)].includes(turn.cwd),
    `archive turn ${runId} was archived under ${turn.cwd}, not the prepared target ${cwd}`)
  return turn
}, 'App trace archive turn for this run in the isolated userData')

/** Canonical recorder records belong to the workspace recorder; the App must never write them. */
export const assertNoAppRecorderRecords = (...cwds) => {
  for (const cwd of cwds) {
    assert.ok(!existsSync(join(cwd, '.scry', 'records')),
      'App wrote canonical recorder records; the workspace recorder owns that directory')
  }
  return { canonicalRecords: 0 }
}

const realpath = (cwd) => {
  try { return realpathSync(cwd) } catch { return cwd }
}

const findArchiveTurn = (userDataDir, runId) => {
  const stack = [join(userDataDir, 'trace-archive-turns-v1')]
  while (stack.length) {
    const dir = stack.pop()
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) { stack.push(path); continue }
      if (!entry.name.endsWith('.json')) continue
      let value
      try { value = JSON.parse(readFileSync(path, 'utf8')) } catch { continue }
      const turn = Array.isArray(value?.turns) ? value.turns.find(item => item?.runId === runId) : undefined
      if (!turn) continue
      return { runId: turn.runId, status: turn.status, done: turn.done, cwd: value.cwd,
        sessionId: value.sessionId, providerId: value.providerId, items: turn.items?.length ?? 0 }
    }
  }
  return null
}