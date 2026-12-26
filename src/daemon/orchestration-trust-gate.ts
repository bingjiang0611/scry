import { createHash } from 'node:crypto'
import { lstatSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { shellEnv, warmShellEnv } from '../main/claude-locate'
import { providerMcpConfigPaths } from '../main/mcp-config'
import { buildMcpExecutionSnapshot, resolveMcpCommandPath, stableJson } from '../main/mcp-execution-trust'
import type { ProviderId } from '../shared/provider'

const TRUST_GATE_PROVIDERS = new Set<ProviderId>(['claude', 'codex', 'qoder', 'opencode', 'antigravity'])

export function isTrustGatedProvider(provider: string | null | undefined): boolean {
  return TRUST_GATE_PROVIDERS.has((provider ?? '') as ProviderId)
}
const MAX_PREPARED_ENTRIES = 4_096
const MAX_CONTEXT_CACHE = 256

interface CachedTrustSnapshot {
  providerId: ProviderId
  cwd: string
  fingerprint: string
  errors: string[]
  envSignature: string
  commands: Map<string, string | undefined>
  stamps: Map<string, string>
}

interface PreparedTrustEntry {
  providerId: ProviderId
  cwd: string
  fingerprint: string
}

/** Durable portion of a baseline: hashes only, never the plaintext environment or raw errors. */
export type AuthorityTrustBaselineRecord =
  | ({ available: true } & PreparedTrustEntry)
  | { available: false; providerId: ProviderId; cwd: string }

export type AuthorityTrustBaselineLoad =
  | { state: 'missing' }
  | { state: 'corrupt' }
  | { state: 'found'; record: AuthorityTrustBaselineRecord }

export interface AuthorityTrustBaselineStore {
  load(runId: string): AuthorityTrustBaselineLoad
  /** Returns false when the record is process-local and cannot be reloaded after eviction. */
  save(runId: string, record: AuthorityTrustBaselineRecord): boolean | void
  delete(runId: string): void
}

type PreparedBaseline =
  | ({ available: true } & PreparedTrustEntry)
  | {
      available: false
      providerId: ProviderId
      cwd: string
      detail: string
      /** True when the authorization-time snapshot itself reported errors, not a build failure. */
      authorizationErrors?: boolean
    }

export function fileStatStamp(filePath: string): string {
  try {
    const link = lstatSync(filePath, { bigint: true })
    const linkPart = `L:${link.dev}:${link.ino}:${link.size}:${link.mtimeNs}:${link.ctimeNs}:${link.mode}`
    const real = realpathSync(filePath)
    if (!link.isSymbolicLink()) return `${linkPart}|P:${real}`
    const target = statSync(filePath, { bigint: true })
    return `${linkPart}|T:${real}:${target.dev}:${target.ino}:${target.size}:${target.mtimeNs}:${target.ctimeNs}:${target.mode}`
  } catch {
    return 'missing'
  }
}

function collectStamps(
  providerId: ProviderId,
  cwd: string,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  executablePaths: Iterable<string | undefined>
): Map<string, string> {
  const stamps = new Map<string, string>()
  for (const configPath of providerMcpConfigPaths(providerId, cwd, homeDir, env)) {
    stamps.set(configPath, fileStatStamp(configPath))
  }
  for (const execPath of executablePaths) {
    if (execPath) stamps.set(execPath, fileStatStamp(execPath))
  }
  return stamps
}

function stampsMatchCurrent(
  cached: CachedTrustSnapshot,
  providerId: ProviderId,
  cwd: string,
  homeDir: string,
  env: NodeJS.ProcessEnv
): boolean {
  const candidateConfigs = providerMcpConfigPaths(providerId, cwd, homeDir, env)
  for (const configPath of candidateConfigs) {
    if (!cached.stamps.has(configPath)) return false
  }
  for (const [command, expected] of cached.commands) {
    if (resolveMcpCommandPath(command, cwd, env.PATH) !== expected) return false
  }
  for (const [path, expected] of cached.stamps) {
    if (fileStatStamp(path) !== expected) return false
  }
  return true
}

function canonicalizeCwd(cwd: string): string {
  try {
    return realpathSync(cwd)
  } catch {
    return cwd
  }
}

// The cache must not hide a changed execution environment: the persisted baseline is the full
// snapshot fingerprint, which includes the effective MCP environment.
function environmentSignature(env: NodeJS.ProcessEnv): string {
  const defined = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined))
  return createHash('sha256').update(stableJson(defined)).digest('hex')
}

export class AuthorityMcpTrustGate {
  readonly #contextCache = new Map<string, CachedTrustSnapshot>()
  readonly #prepared = new Map<string, PreparedBaseline>()
  readonly #buildSnapshot: typeof buildMcpExecutionSnapshot
  readonly #getEnv: () => NodeJS.ProcessEnv
  readonly #store?: AuthorityTrustBaselineStore
  #rehashCount = 0

  constructor(options?: {
    buildSnapshot?: typeof buildMcpExecutionSnapshot
    getEnv?: () => NodeJS.ProcessEnv
    baselineStore?: AuthorityTrustBaselineStore
  }) {
    this.#buildSnapshot = options?.buildSnapshot ?? buildMcpExecutionSnapshot
    this.#getEnv = options?.getEnv ?? shellEnv
    this.#store = options?.baselineStore
    if (!options?.getEnv) void warmShellEnv()
  }

  rehashCount(): number {
    return this.#rehashCount
  }

  #resolveOrBuild(
    providerId: ProviderId,
    rawCwd: string
  ): { ok: true; entry: CachedTrustSnapshot } | { ok: false; detail: string } {
    const cwd = canonicalizeCwd(rawCwd)
    const env = this.#getEnv()
    const envSignature = environmentSignature(env)
    const homeDir = homedir()
    const settingSources = providerId === 'claude' ? (env.SCRY_CLAUDE_SETTING_SOURCES ?? '') : ''
    const cacheKey = `${providerId}\0${cwd}\0${settingSources}`
    const cached = this.#contextCache.get(cacheKey)
    if (
      cached &&
      cached.envSignature === envSignature &&
      stampsMatchCurrent(cached, providerId, cwd, homeDir, env)
    ) {
      return { ok: true, entry: cached }
    }

    try {
      this.#rehashCount += 1
      const commands = new Map<string, string | undefined>()
      const snapshot = this.#buildSnapshot({
        onResolveCommand: (command, path) => commands.set(command, path),
        providerId,
        cwd,
        homeDir,
        settingSources: providerId === 'claude' ? env.SCRY_CLAUDE_SETTING_SOURCES : undefined,
        env
      })
      const stamps = collectStamps(providerId, cwd, homeDir, env, commands.values())
      const entry: CachedTrustSnapshot = {
        commands,
        providerId,
        cwd,
        fingerprint: snapshot.fingerprint,
        errors: snapshot.errors,
        envSignature,
        stamps
      }
      this.#contextCache.delete(cacheKey)
      this.#contextCache.set(cacheKey, entry)
      while (this.#contextCache.size > MAX_CONTEXT_CACHE) {
        const oldest = this.#contextCache.keys().next().value
        if (oldest === undefined) break
        this.#contextCache.delete(oldest)
      }
      return { ok: true, entry }
    } catch (error) {
      this.#contextCache.delete(cacheKey)
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  #remember(runId: string, baseline: PreparedBaseline): void {
    this.#prepared.delete(runId)
    this.#prepared.set(runId, baseline)
    while (this.#prepared.size > MAX_PREPARED_ENTRIES) {
      const oldest = this.#prepared.keys().next().value
      if (oldest === undefined) break
      this.#prepared.delete(oldest)
    }
  }

  #readStored(runId: string): { found: true; baseline: PreparedBaseline } | { found: false } {
    let loaded: AuthorityTrustBaselineLoad
    try {
      loaded = this.#store?.load(runId) ?? { state: 'missing' }
    } catch {
      return {
        found: true,
        baseline: { available: false, providerId: '' as ProviderId, cwd: '', detail: '无法读取 MCP 信任基线' }
      }
    }
    if (loaded.state === 'missing') return { found: false }
    if (loaded.state === 'corrupt') {
      // A damaged row stays fail-closed; it is never replaced by a fresh snapshot.
      return {
        found: true,
        baseline: { available: false, providerId: '' as ProviderId, cwd: '', detail: 'MCP 信任基线记录损坏' }
      }
    }
    if (loaded.record.available) return { found: true, baseline: loaded.record }
    return { found: true, baseline: { ...loaded.record, detail: '授权时无法获取 MCP 信任快照' } }
  }

  #loadStored(runId: string): PreparedBaseline | undefined {
    const stored = this.#readStored(runId)
    return stored.found ? stored.baseline : undefined
  }

  #persist(runId: string, baseline: PreparedBaseline): boolean {
    if (!this.#store) return false
    const record: AuthorityTrustBaselineRecord = baseline.available
      ? {
          available: true,
          providerId: baseline.providerId,
          cwd: baseline.cwd,
          fingerprint: baseline.fingerprint
        }
      : { available: false, providerId: baseline.providerId, cwd: baseline.cwd }
    return this.#store.save(runId, record) !== false
  }

  #rememberPersisted(runId: string, baseline: PreparedBaseline): void {
    this.#persist(runId, baseline)
    this.#remember(runId, baseline)
  }

  /**
   * F27: a snapshot that reported errors at authorization has no usable baseline. It is recorded as
   * unavailable (the only classification the persisted record carries) so the error disappearing
   * later under the same full fingerprint cannot turn it into an accepted authorization value.
   * Raw snapshot errors stay in memory only and are never persisted.
   */
  #baselineFromSnapshot(entry: CachedTrustSnapshot): PreparedBaseline {
    if (entry.errors.length > 0) {
      return {
        available: false,
        providerId: entry.providerId,
        cwd: entry.cwd,
        detail: `MCP 配置无法安全执行：${entry.errors.join('；')}`,
        authorizationErrors: true
      }
    }
    return {
      available: true,
      providerId: entry.providerId,
      cwd: entry.cwd,
      fingerprint: entry.fingerprint
    }
  }

  /**
   * Captures the authorization-time snapshot once. A snapshot that cannot be obtained leaves a
   * fail-closed marker; retried creation or a repeated completion must neither retry the capture
   * nor refresh a baseline that already existed when the run was admitted.
   */
  prepare(
    runId: string,
    provider: string | null | undefined,
    cwd: string | null | undefined,
    options?: { persist?: boolean; capture?: boolean }
  ): void | (() => void) {
    const providerId = (provider ?? '') as ProviderId
    if (!cwd || !TRUST_GATE_PROVIDERS.has(providerId)) return
    if (this.#prepared.has(runId)) return
    const stored = this.#readStored(runId)
    if (stored.found) {
      this.#remember(runId, stored.baseline)
      return
    }
    if (options?.capture === false) return
    const canonicalCwd = canonicalizeCwd(cwd)
    const resolved = this.#resolveOrBuild(providerId, canonicalCwd)
    const persisted = options?.persist !== false
    const baseline = resolved.ok
      ? this.#baselineFromSnapshot(resolved.entry)
      : { available: false as const, providerId, cwd: canonicalCwd, detail: resolved.detail }
    if (persisted) this.#rememberPersisted(runId, baseline)
    else this.#remember(runId, baseline)
    return () => {
      if (this.#prepared.get(runId) !== baseline) return
      this.#prepared.delete(runId)
      if (!persisted) return
      try {
        this.#store?.delete(runId)
      } catch {
        // The entry was created by this acceptance; a failed delete still fails closed.
      }
    }
  }

  prepareIfAbsent(
    runId: string,
    provider: string | null | undefined,
    cwd: string | null | undefined,
    options?: { persist?: boolean; capture?: boolean }
  ): void | (() => void) {
    return this.prepare(runId, provider, cwd, options)
  }

  hasAuthorizationBaseline(runId: string, provider: string | null | undefined, cwd: string | null | undefined): boolean {
    const providerId = (provider ?? '') as ProviderId
    if (!cwd || !TRUST_GATE_PROVIDERS.has(providerId)) return true
    const prepared = this.#prepared.get(runId) ?? this.#loadStored(runId)
    if (!prepared || !prepared.available) return false
    return prepared.providerId === providerId && prepared.cwd === canonicalizeCwd(cwd)
  }

  /** Both verification paths reject identity or fingerprint drift without changing the baseline. */
  #verifyPrepared(
    runId: string,
    providerId: ProviderId,
    canonicalCwd: string,
    requireBaseline = false
  ): { ok: true } | { ok: false; detail: string } {
    const prepared = this.#prepared.get(runId) ?? this.#loadStored(runId)
    if (prepared && !prepared.available) {
      if (prepared.authorizationErrors) {
        // Keep reporting the concrete current errors while they are still present, like before the
        // error baseline was captured; once they disappear, the captured errors still fail closed.
        const current = this.#resolveOrBuild(providerId, canonicalCwd)
        if (current.ok && current.entry.errors.length > 0) {
          return { ok: false, detail: `MCP 配置无法安全执行：${current.entry.errors.join('；')}` }
        }
      }
      return { ok: false, detail: `无法获取 MCP 信任基线：${prepared.detail}` }
    }
    if (prepared && (prepared.providerId !== providerId || prepared.cwd !== canonicalCwd)) {
      return { ok: false, detail: 'MCP 信任基线与本次运行的身份不一致，已拒绝执行' }
    }
    if (!prepared && requireBaseline) {
      return { ok: false, detail: '无法证明授权时的 MCP 信任基线，已拒绝执行' }
    }
    const resolved = this.#resolveOrBuild(providerId, canonicalCwd)
    if (!resolved.ok) return resolved
    if (resolved.entry.errors.length > 0) {
      return { ok: false, detail: `MCP 配置无法安全执行：${resolved.entry.errors.join('；')}` }
    }
    if (prepared && resolved.entry.fingerprint !== prepared.fingerprint) {
      return { ok: false, detail: 'MCP 配置在授权后发生变化，已拒绝执行' }
    }
    return { ok: true }
  }

  prepareAndVerify(
    runId: string,
    provider: string | null | undefined,
    cwd: string | null | undefined,
    options?: { requireBaseline?: boolean }
  ): { ok: true } | { ok: false; detail: string } {
    const providerId = (provider ?? '') as ProviderId
    if (!cwd || !TRUST_GATE_PROVIDERS.has(providerId)) return { ok: true }
    const canonicalCwd = canonicalizeCwd(cwd)
    const requireBaseline = options?.requireBaseline === true
    if (requireBaseline || this.#prepared.has(runId) || this.#readStored(runId).found) {
      return this.#verifyPrepared(runId, providerId, canonicalCwd, requireBaseline)
    }
    const resolved = this.#resolveOrBuild(providerId, canonicalCwd)
    if (!resolved.ok) {
      const baseline = { available: false as const, providerId, cwd: canonicalCwd, detail: resolved.detail }
      this.#rememberPersisted(runId, baseline)
      return resolved
    }
    const baseline = this.#baselineFromSnapshot(resolved.entry)
    this.#rememberPersisted(runId, baseline)
    if (resolved.entry.errors.length > 0) {
      return { ok: false, detail: `MCP 配置无法安全执行：${resolved.entry.errors.join('；')}` }
    }
    return { ok: true }
  }

  /**
   * `requireBaseline` fails closed when no authorization-time snapshot exists (for example after a
   * restart dropped the in-memory baseline). Providers outside the gate keep their existing semantics.
   */
  verify(
    runId: string,
    provider: string | null | undefined,
    cwd: string | null | undefined,
    options?: { requireBaseline?: boolean }
  ): { ok: true } | { ok: false; detail: string } {
    const providerId = (provider ?? '') as ProviderId
    if (!cwd || !TRUST_GATE_PROVIDERS.has(providerId)) return { ok: true }
    return this.#verifyPrepared(runId, providerId, canonicalizeCwd(cwd), options?.requireBaseline === true)
  }

  delete(runId: string): void {
    this.#prepared.delete(runId)
    try {
      this.#store?.delete(runId)
    } catch {
      // Memory is cleared; an unreadable store row fails closed on the next restart.
    }
  }
}
