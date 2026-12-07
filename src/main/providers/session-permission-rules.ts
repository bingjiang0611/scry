import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { SessionPermissionRuleAccess } from './types'

export interface SessionPermissionRule {
  toolName: string
  ruleContent: string
}

const MAX_SESSIONS = 200
const MAX_RULES_PER_SESSION = 100
const MAX_TEXT = 240
const LOCK_ATTEMPTS = 200
const LOCK_RETRY_MS = 5
const LOCK_STALE_MS = 10_000

/**
 * A2: the desktop and the daemon host both run Providers against the same userData, so every
 * read-modify-write goes through one lock and re-reads the file inside it. Without that, two
 * writers each hold their own copy and the later one silently drops the other's rules.
 */
async function withLock<T>(path: string, run: () => T): Promise<T> {
  const lock = `${path}.lock`
  for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
    try {
      closeSync(openSync(lock, 'wx', 0o600))
      try {
        return run()
      } finally {
        rmSync(lock, { force: true })
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') throw error
      // A writer that died mid-write must not block the file forever. The age comes from the
      // filesystem, not from the lock's content: the lock is created empty, so a content-based age
      // reads `Number('') === 0` and every lock would look stale on the first retry.
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true })
      } catch {
        // The lock vanished between the failed create and this read: retrying is the same either way.
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_MS))
    }
  }
  throw new Error('session permission rules are locked by another process')
}

/**
 * A2: the daemon persists accepted "本会话" rules so they survive the Provider process. Claude and
 * Qoder CLIs exit with each run, so a rule that only reached the process disappears with it; the
 * durable copy is the source when the session is started or resumed again.
 */
export class SessionPermissionRuleStore {
  readonly #path: string

  constructor(path: string) {
    this.#path = path
  }

  static inUserData(userDataDir: string): SessionPermissionRuleStore {
    return new SessionPermissionRuleStore(join(userDataDir, 'session-permission-rules.json'))
  }

  /**
   * A2: the durable key is the session key, not whichever native id a Provider adapter happens to
   * hold, so the same native id under another Provider, cwd or profile cannot inherit these rules.
   */
  scopedBy(sessionKeyOf: (nativeSessionId: string) => string): SessionPermissionRuleAccess {
    const store = this
    return {
      rules: (nativeSessionId) => nativeSessionId ? store.rules(sessionKeyOf(nativeSessionId)) : [],
      // The Provider already applied the rule in this process, so a durable copy that could not be
      // written is a cache miss on the next launch, never a permission this turn relies on.
      record: (nativeSessionId, rules) => { void store.record(sessionKeyOf(nativeSessionId), rules).catch(() => {}) }
    }
  }

  rules(sessionKey: string | undefined): SessionPermissionRule[] {
    if (!sessionKey) return []
    return this.#load()[sessionKey] ?? []
  }

  /** Records exact, wildcard-free rules; anything else is ignored rather than guessed. */
  async record(sessionKey: string, rules: readonly SessionPermissionRule[]): Promise<void> {
    if (!sessionKey) return
    const accepted = rules.filter(isExactRule)
    if (accepted.length === 0) return
    await withLock(this.#path, () => {
      const all = this.#load()
      const merged = [...(all[sessionKey] ?? [])]
      for (const rule of accepted) {
        if (!merged.some((existing) => existing.toolName === rule.toolName && existing.ruleContent === rule.ruleContent)) {
          merged.push(rule)
        }
      }
      const keys = Object.keys(all)
      if (!keys.includes(sessionKey) && keys.length >= MAX_SESSIONS) {
        // Bound the file: drop the oldest inserted session, never the one being written.
        const [oldest] = keys
        if (oldest !== undefined) delete all[oldest]
      }
      all[sessionKey] = merged.slice(-MAX_RULES_PER_SESSION)
      this.#save(all)
    })
  }

  async clear(sessionKey: string): Promise<void> {
    await withLock(this.#path, () => {
      const all = this.#load()
      if (!(sessionKey in all)) return
      delete all[sessionKey]
      this.#save(all)
    })
  }

  #load(): Record<string, SessionPermissionRule[]> {
    try {
      const parsed = JSON.parse(readFileSync(this.#path, 'utf8')) as unknown
      const result: Record<string, SessionPermissionRule[]> = {}
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [sessionKey, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (!Array.isArray(value)) continue
          const rules = value.filter(isExactRule)
          if (rules.length > 0) result[sessionKey] = rules
        }
      }
      return result
    } catch {
      return {}
    }
  }

  #save(all: Record<string, SessionPermissionRule[]>): void {
    mkdirSync(dirname(this.#path), { recursive: true, mode: 0o700 })
    const temp = `${this.#path}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(all), { mode: 0o600 })
    renameSync(temp, this.#path)
  }
}

function isExactRule(value: unknown): value is SessionPermissionRule {
  const rule = value as Partial<SessionPermissionRule> | null
  if (!rule || typeof rule.toolName !== 'string' || typeof rule.ruleContent !== 'string') return false
  const toolName = rule.toolName.trim()
  const ruleContent = rule.ruleContent.trim()
  return Boolean(
    toolName &&
    ruleContent &&
    toolName.length <= MAX_TEXT &&
    ruleContent.length <= MAX_TEXT &&
    !toolName.includes('*') &&
    !ruleContent.includes('*')
  )
}

/** SDK allow-list entries (`Tool(rule)`), the shape Claude's `settings.permissions.allow` expects. */
export function permissionAllowEntries(rules: readonly SessionPermissionRule[]): string[] {
  return rules.filter(isExactRule).map((rule) => `${rule.toolName.trim()}(${rule.ruleContent.trim()})`)
}
