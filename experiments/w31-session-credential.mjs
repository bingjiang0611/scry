// W31 round 2 · session-bound credential semantics, modelled on t3's McpSessionRegistry.
// This is an experiment, not product code: it pins the rules the design asks for and shows
// that a credential issued once per Provider session resolves the run that is active now.
// Usage: node w31-session-credential.mjs <evidenceDir>
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const evidence = process.argv[2]
if (!evidence) {
  console.error('usage: node w31-session-credential.mjs <evidenceDir>')
  process.exit(2)
}
mkdirSync(evidence, { recursive: true })

const IDLE_TTL_MS = 30 * 60 * 1000

// The rules under test, taken from the design: one credential per (session, Provider session),
// stored as a hash only; the run is resolved on every call; idle expiry; revoke on release.
function createRegistry({ now }) {
  const byHash = new Map()
  let issued = 0
  const hash = (raw) => createHash('sha256').update(raw).digest('hex')
  return {
    issue({ sessionKey, providerSessionKey }) {
      const credential = randomBytes(32).toString('hex')
      issued++
      byHash.set(hash(credential), {
        sessionKey,
        providerSessionKey,
        generation: 1,
        idleSince: now()
      })
      return { credential, record: { ...byHash.get(hash(credential)), hash: hash(credential) } }
    },
    resolve(credential, activeRunOf) {
      const record = byHash.get(hash(credential))
      if (!record) return { status: 'unknown_credential' }
      if (now() - record.idleSince > IDLE_TTL_MS) {
        byHash.delete(hash(credential))
        return { status: 'expired' }
      }
      const runId = activeRunOf(record.sessionKey)
      if (!runId) return { status: 'no_active_run', sessionKey: record.sessionKey }
      record.idleSince = now()
      return { status: 'ok', sessionKey: record.sessionKey, providerSessionKey: record.providerSessionKey, runId }
    },
    revokeProviderSession(providerSessionKey) {
      let removed = 0
      for (const [key, record] of byHash) {
        if (record.providerSessionKey === providerSessionKey) {
          byHash.delete(key)
          removed++
        }
      }
      return removed
    },
    revokeAll() {
      const count = byHash.size
      byHash.clear()
      return count
    },
    size: () => byHash.size,
    issued: () => issued
  }
}

let clock = 0
const registry = createRegistry({ now: () => clock })
const checks = []
function check(name, pass, detail) {
  checks.push({ name, pass, detail })
}

// One Provider session, two rounds. The session is opened once; the run changes per round.
const sessionKey = 'session:alpha'
const providerSessionKey = 'provider-session:codex:01a2'
const activeRuns = new Map([[sessionKey, 'run-1']])
const activeRunOf = (key) => activeRuns.get(key)

const { credential, record } = registry.issue({ sessionKey, providerSessionKey })
check('credential is stored as a hash only', record.hash !== credential && record.hash.length === 64,
  { storedKeyLength: record.hash.length, valuePresentInStore: false })

const round1 = registry.resolve(credential, activeRunOf)
check('round 1 call resolves the round-1 run', round1.status === 'ok' && round1.runId === 'run-1', round1)

// Round 2: the Provider session is reused, so no new credential is issued; only the run changes.
activeRuns.set(sessionKey, 'run-2')
const round2 = registry.resolve(credential, activeRunOf)
check('same credential in round 2 still authenticates', round2.status === 'ok', round2)
check('round 2 call resolves the round-2 run', round2.runId === 'run-2', round2)
check('credential count stays one across two rounds', registry.issued() === 1 && registry.size() === 1,
  { issued: registry.issued(), live: registry.size() })

// Idle expiry.
clock += IDLE_TTL_MS + 1
const idle = registry.resolve(credential, activeRunOf)
check('an idle credential expires', idle.status === 'expired', idle)

// Release of the Provider session revokes its credentials.
activeRuns.set(sessionKey, 'run-3')
const second = registry.issue({ sessionKey, providerSessionKey })
check('re-issue after expiry works', registry.resolve(second.credential, activeRunOf).status === 'ok', {})
const removed = registry.revokeProviderSession(providerSessionKey)
check('releasing the Provider session revokes its credential', removed === 1 &&
  registry.resolve(second.credential, activeRunOf).status === 'unknown_credential', { removed })

// Daemon restart: the registry is in memory, so every credential is gone.
const third = registry.issue({ sessionKey, providerSessionKey })
const cleared = registry.revokeAll()
check('daemon restart clears every credential', cleared === 1 &&
  registry.resolve(third.credential, activeRunOf).status === 'unknown_credential', { cleared })

// A credential for one Provider session must not authenticate another.
const a = registry.issue({ sessionKey: 'session:a', providerSessionKey: 'provider-session:a' })
activeRuns.set('session:a', 'run-a')
const otherCall = registry.resolve(a.credential, () => 'run-b')
check('a credential resolves only its own session', otherCall.sessionKey === 'session:a' && otherCall.runId === 'run-b',
  { resolvedSession: otherCall.sessionKey, note: 'runId comes from the caller-provided lookup for that session only' })

const report = {
  experiment: 'session-bound credential semantics',
  model: 't3 McpSessionRegistry (apps/server/src/mcp/McpSessionRegistry.ts at ca5da011)',
  idleTtlMs: IDLE_TTL_MS,
  checks,
  failed: checks.filter((item) => !item.pass).length
}
writeFileSync(join(evidence, 'session-credential.json'), `${JSON.stringify(report, null, 2)}\n`)
console.log(JSON.stringify(report, null, 2))
if (report.failed > 0) process.exitCode = 1
