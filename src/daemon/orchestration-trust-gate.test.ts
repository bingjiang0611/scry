import 'reflect-metadata'
import { afterEach, describe, expect, it } from 'vitest'
import { linkSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { buildMcpExecutionSnapshot } from '../main/mcp-execution-trust'
import {
  AuthorityMcpTrustGate,
  type AuthorityTrustBaselineRecord,
  type AuthorityTrustBaselineStore
} from './orchestration-trust-gate'
import { cleanupTempDirs, tempDir } from './host-process.fixtures'

afterEach(cleanupTempDirs)

function codexWorkspace(): { cwd: string; configPath: string } {
  const ws = join(tempDir(), 'ws-trust-gate')
  mkdirSync(join(ws, '.codex'), { recursive: true, mode: 0o700 })
  const configPath = join(ws, '.codex', 'config.toml')
  writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
  return { cwd: realpathSync(ws), configPath }
}

describe('AuthorityMcpTrustGate authorization baseline', () => {
  it('checks the canonical command path even when a new parent resolves to the same executable inode', () => {
    const { cwd, configPath } = codexWorkspace()
    const bin = join(cwd, 'bin')
    const next = join(cwd, 'next')
    mkdirSync(bin)
    mkdirSync(next)
    writeFileSync(join(bin, 'sample'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    linkSync(join(bin, 'sample'), join(next, 'sample'))
    const current = join(cwd, 'current')
    symlinkSync(bin, current)
    writeFileSync(configPath, '[mcp_servers.review]\ncommand = "./current/sample"\n')
    const gate = new AuthorityMcpTrustGate({ getEnv: () => ({}) })
    gate.prepare('queued', 'codex', cwd)
    expect(gate.verify('queued', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })
    symlinkSync(next, join(cwd, 'update'))
    renameSync(join(cwd, 'update'), current)
    expect(gate.verify('queued', 'codex', cwd, { requireBaseline: true })).toMatchObject({ ok: false })
  })

  it.each(['absolute link', 'relative link', 'earlier PATH entry', 'new command'])(
    'rechecks the approved executable after a change to the %s, with no config or environment change', (scenario) => {
      const { cwd, configPath } = codexWorkspace()
      const first = join(cwd, 'first')
      const second = join(cwd, 'second')
      for (const dir of [first, second]) mkdirSync(dir)
      const original = join(second, 'sample')
      const selected = join(first, 'sample')
      writeFileSync(original, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const link = scenario.endsWith('link')
      if (link) symlinkSync(original, selected)
      const command = scenario === 'relative link' ? './first/sample' : link ? selected : 'sample'
      writeFileSync(configPath, `[mcp_servers.review]\ncommand = "${command}"\n`)
      const path = scenario === 'new command' ? first : [first, second].join(delimiter)
      const gate = new AuthorityMcpTrustGate({ getEnv: () => ({ PATH: path }) })
      gate.prepare('queued', 'codex', cwd)
      expect(gate.verify('queued', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })
      const replacement = join(first, 'next')
      writeFileSync(replacement, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      if (link) {
        symlinkSync(replacement, join(first, 'new-link'))
        renameSync(join(first, 'new-link'), selected)
      } else {
        renameSync(replacement, selected)
      }
      expect(gate.verify('queued', 'codex', cwd, { requireBaseline: true })).toMatchObject({ ok: false })
      expect(gate.prepareAndVerify('fresh', 'codex', cwd)).toEqual({ ok: true })
    })

  it('rejects dispatch when the authorization-time snapshot could not be obtained', () => {
    const { cwd } = codexWorkspace()
    let calls = 0
    const gate = new AuthorityMcpTrustGate({
      buildSnapshot: (args) => {
        calls += 1
        if (calls === 1) throw new Error('mcp snapshot unavailable')
        return buildMcpExecutionSnapshot(args)
      }
    })
    gate.prepareIfAbsent('run-unavailable', 'codex', cwd)
    const verified = gate.verify('run-unavailable', 'codex', cwd)
    expect(verified.ok).toBe(false)
    if (!verified.ok) expect(verified.detail).toContain('无法获取')
  })

  it('keeps rejecting after an unavailable baseline even when a retry could obtain a snapshot', () => {
    const { cwd } = codexWorkspace()
    let calls = 0
    const gate = new AuthorityMcpTrustGate({
      buildSnapshot: (args) => {
        calls += 1
        if (calls === 1) throw new Error('mcp snapshot unavailable')
        return buildMcpExecutionSnapshot(args)
      }
    })
    gate.prepare('run-unavailable-retry', 'codex', cwd)
    gate.prepareIfAbsent('run-unavailable-retry', 'codex', cwd)
    expect(gate.verify('run-unavailable-retry', 'codex', cwd).ok).toBe(false)
    expect(calls).toBe(1)
  })

  it('keeps a real admission-time baseline across retries and leaves non-gated providers alone', () => {
    const { cwd, configPath } = codexWorkspace()
    const gate = new AuthorityMcpTrustGate()
    gate.prepare('run-baseline', 'codex', cwd)
    writeFileSync(configPath, '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2"]\n')
    gate.prepareIfAbsent('run-baseline', 'codex', cwd)
    const changed = gate.verify('run-baseline', 'codex', cwd)
    expect(changed.ok).toBe(false)
    if (!changed.ok) expect(changed.detail).toContain('授权后发生变化')

    gate.prepareIfAbsent('run-pi', 'pi', cwd)
    expect(gate.verify('run-pi', 'pi', cwd)).toEqual({ ok: true })
  })

  it('requires an authorization-time baseline for gated providers without blocking other providers', () => {
    const { cwd } = codexWorkspace()
    const gate = new AuthorityMcpTrustGate()
    expect(gate.verify('run-restarted', 'codex', cwd, { requireBaseline: true }).ok).toBe(false)
    expect(gate.verify('run-restarted-pi', 'pi', cwd, { requireBaseline: true })).toEqual({ ok: true })
    gate.prepare('run-fresh', 'codex', cwd)
    expect(gate.verify('run-fresh', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })
  })

  it('rejects the same cwd and targets when the snapshot fingerprint differs by execution environment', () => {
    const { cwd } = codexWorkspace()
    let env: NodeJS.ProcessEnv = { ...process.env, PATH: '/bin:/usr/bin' }
    const snapshots: Array<{ cwd: string; targets: unknown; fingerprint: string }> = []
    const gate = new AuthorityMcpTrustGate({
      getEnv: () => env,
      buildSnapshot: (args) => {
        const snapshot = buildMcpExecutionSnapshot(args)
        snapshots.push({ cwd: snapshot.cwd, targets: snapshot.targets, fingerprint: snapshot.fingerprint })
        return snapshot
      }
    })
    gate.prepare('run-env-fingerprint', 'codex', cwd)
    env = { ...process.env, PATH: '/usr/local/bin:/usr/bin:/bin' }
    const verified = gate.verify('run-env-fingerprint', 'codex', cwd)
    expect(verified.ok).toBe(false)
    if (!verified.ok) expect(verified.detail).toContain('授权后发生变化')
    expect(snapshots).toHaveLength(2)
    expect(snapshots[1]!.cwd).toBe(snapshots[0]!.cwd)
    expect(snapshots[1]!.targets).toEqual(snapshots[0]!.targets)
    expect(snapshots[1]!.fingerprint).not.toBe(snapshots[0]!.fingerprint)
  })

  it('persists only hashed baseline records and never the plaintext environment or raw snapshot error', () => {
    const { cwd } = codexWorkspace()
    const saved: Array<{ runId: string; record: unknown }> = []
    const store: AuthorityTrustBaselineStore = {
      load: () => ({ state: 'missing' }),
      save: (runId, record) => { saved.push({ runId, record }) },
      delete: () => {}
    }
    const unavailable = new AuthorityMcpTrustGate({
      buildSnapshot: () => { throw new Error('raw snapshot failure secret-token') },
      baselineStore: store
    })
    unavailable.prepare('run-unavailable-store', 'codex', cwd)
    expect(saved).toEqual([{
      runId: 'run-unavailable-store',
      record: { available: false, providerId: 'codex', cwd: realpathSync(cwd) }
    }])
    expect(JSON.stringify(saved)).not.toContain('secret-token')

    const available = new AuthorityMcpTrustGate({ baselineStore: store })
    available.prepare('run-available-store', 'codex', cwd)
    expect(saved).toHaveLength(2)
    expect(Object.keys(saved[1]!.record as Record<string, unknown>).sort())
      .toEqual(['available', 'cwd', 'fingerprint', 'providerId'])
  })

  it('does not capture a fresh baseline in prepareAndVerify when an existing run requires one', () => {
    const { cwd } = codexWorkspace()
    let saveCalls = 0
    const gate = new AuthorityMcpTrustGate({
      baselineStore: {
        load: () => ({ state: 'missing' }),
        save: () => { saveCalls += 1 },
        delete: () => {}
      }
    })
    const rejected = gate.prepareAndVerify('run-existing-missing', 'codex', cwd, { requireBaseline: true })
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.detail).toContain('信任基线')
    expect(saveCalls).toBe(0)
    expect(gate.verify('run-existing-missing', 'codex', cwd, { requireBaseline: true }).ok).toBe(false)
  })

  // F27: the authorization-time snapshot had errors, so its baseline cannot become usable just because
  // the error condition disappeared without changing the full snapshot fingerprint.
  it('F27: keeps rejecting a baseline captured while the snapshot had errors after the error clears', () => {
    const { cwd } = codexWorkspace()
    let withError = true
    const fingerprints: string[] = []
    const gate = new AuthorityMcpTrustGate({
      // A changed environment rebuilds the snapshot while leaving the fingerprint untouched.
      getEnv: () => ({ PATH: '/usr/bin:/bin', F27_CACHE_KEY: withError ? 'error' : 'clean' }),
      buildSnapshot: (args) => {
        const snapshot = buildMcpExecutionSnapshot(args)
        fingerprints.push(snapshot.fingerprint)
        return withError ? { ...snapshot, errors: ['MCP 配置错误：含凭据代理不可隔离'] } : snapshot
      }
    })
    gate.prepare('run-error-baseline', 'codex', cwd)
    withError = false
    const verified = gate.verify('run-error-baseline', 'codex', cwd)
    expect(verified.ok).toBe(false)
    if (!verified.ok) expect(verified.detail).toContain('无法获取 MCP 信任基线')
    expect(gate.hasAuthorizationBaseline('run-error-baseline', 'codex', cwd)).toBe(false)
    expect(fingerprints).toHaveLength(2)
    expect(fingerprints[1]).toBe(fingerprints[0])
  })

  it('F27: persists an error baseline only as an unavailable classification and rejects it after restart', () => {
    const { cwd } = codexWorkspace()
    const saved = new Map<string, AuthorityTrustBaselineRecord>()
    const store: AuthorityTrustBaselineStore = {
      load: (runId) => {
        const record = saved.get(runId)
        return record ? { state: 'found', record } : { state: 'missing' }
      },
      save: (runId, record) => { saved.set(runId, record) },
      delete: (runId) => { saved.delete(runId) }
    }
    let withError = true
    const buildSnapshot: typeof buildMcpExecutionSnapshot = (args) => {
      const snapshot = buildMcpExecutionSnapshot(args)
      return withError ? { ...snapshot, errors: ['MCP 配置错误：secret-token HTTPS_PROXY 不可隔离'] } : snapshot
    }
    const first = new AuthorityMcpTrustGate({ buildSnapshot, baselineStore: store })
    const rejected = first.prepareAndVerify('run-error-restart', 'codex', cwd)
    expect(rejected.ok).toBe(false)
    if (!rejected.ok) expect(rejected.detail).toContain('无法安全执行')
    expect(saved.get('run-error-restart')).toEqual({
      available: false,
      providerId: 'codex',
      cwd: realpathSync(cwd)
    })
    expect(JSON.stringify([...saved.values()])).not.toContain('secret-token')

    withError = false
    const restarted = new AuthorityMcpTrustGate({ buildSnapshot, baselineStore: store })
    expect(restarted.verify('run-error-restart', 'codex', cwd, { requireBaseline: true }).ok).toBe(false)
    expect(restarted.prepareAndVerify('run-error-restart', 'codex', cwd).ok).toBe(false)
  })

  it('F27: a queued error baseline is rejected the same way in memory and after restart once the error clears', () => {
    const { cwd } = codexWorkspace()
    const saved = new Map<string, AuthorityTrustBaselineRecord>()
    const store: AuthorityTrustBaselineStore = {
      load: (runId) => {
        const record = saved.get(runId)
        return record ? { state: 'found', record } : { state: 'missing' }
      },
      save: (runId, record) => { saved.set(runId, record) },
      delete: (runId) => { saved.delete(runId) }
    }
    let withError = true
    const buildSnapshot: typeof buildMcpExecutionSnapshot = (args) => {
      const snapshot = buildMcpExecutionSnapshot(args)
      return withError ? { ...snapshot, errors: ['MCP 配置错误：含凭据代理不可隔离'] } : snapshot
    }
    const first = new AuthorityMcpTrustGate({ buildSnapshot, baselineStore: store })
    first.prepare('run-queued-error', 'codex', cwd)
    expect(saved.get('run-queued-error')).toEqual({
      available: false,
      providerId: 'codex',
      cwd: realpathSync(cwd)
    })

    withError = false
    expect(first.verify('run-queued-error', 'codex', cwd).ok).toBe(false)
    const restarted = new AuthorityMcpTrustGate({ buildSnapshot, baselineStore: store })
    expect(restarted.verify('run-queued-error', 'codex', cwd, { requireBaseline: true }).ok).toBe(false)
  })

  it('F27: a credential-bearing proxy error is not masked when the proxy is removed from the same fingerprint', () => {
    const { cwd, configPath } = codexWorkspace()
    writeFileSync(configPath, '[mcp_servers.remote]\nurl = "https://mcp.example.test"\n')
    const proxyEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      HTTPS_PROXY: 'http://proxy-user:proxy-secret@proxy.example.test:8080'
    }
    const cleanEnv: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }
    const withProxy = buildMcpExecutionSnapshot({ providerId: 'codex', cwd, homeDir: homedir(), env: proxyEnv })
    const withoutProxy = buildMcpExecutionSnapshot({ providerId: 'codex', cwd, homeDir: homedir(), env: cleanEnv })
    expect(withProxy.errors).toContainEqual(expect.stringContaining('无法与含凭据代理环境隔离'))
    expect(withoutProxy.errors).toEqual([])
    expect(withoutProxy.fingerprint).toBe(withProxy.fingerprint)

    let env = proxyEnv
    const gate = new AuthorityMcpTrustGate({ getEnv: () => env })
    gate.prepare('run-proxy-error', 'codex', cwd)
    env = cleanEnv
    const verified = gate.verify('run-proxy-error', 'codex', cwd)
    expect(verified.ok).toBe(false)
    if (!verified.ok) expect(verified.detail).toContain('无法安全执行')
  })

  it('fails closed on a corrupt stored baseline instead of capturing a fresh snapshot', () => {
    const { cwd } = codexWorkspace()
    let buildCalls = 0
    let saveCalls = 0
    const gate = new AuthorityMcpTrustGate({
      buildSnapshot: (args) => {
        buildCalls += 1
        return buildMcpExecutionSnapshot(args)
      },
      baselineStore: {
        load: () => ({ state: 'corrupt' }),
        save: () => { saveCalls += 1 },
        delete: () => {}
      }
    })
    gate.prepare('run-corrupt-store', 'codex', cwd)
    const verified = gate.verify('run-corrupt-store', 'codex', cwd, { requireBaseline: true })
    expect(verified.ok).toBe(false)
    if (!verified.ok) expect(verified.detail).toContain('信任基线')
    expect(buildCalls).toBe(0)
    expect(saveCalls).toBe(0)
  })

  it('F10: keeps process-local baselines under durable cache pressure while evicted durable entries reload from the store', () => {
    const { cwd } = codexWorkspace()
    const saved = new Map<string, AuthorityTrustBaselineRecord>()
    const store: AuthorityTrustBaselineStore = {
      load: (runId) => {
        const record = saved.get(runId)
        return record ? { state: 'found', record } : { state: 'missing' }
      },
      save: (runId, record) => {
        if (runId.startsWith('delegation-wake:')) return false
        saved.set(runId, record)
        return true
      },
      delete: (runId) => { saved.delete(runId) }
    }
    const gate = new AuthorityMcpTrustGate({ baselineStore: store })
    const wakeKey = 'delegation-wake:held'
    gate.prepareIfAbsent(wakeKey, 'codex', cwd, { persist: false })
    gate.prepareIfAbsent('delegation-first-run', 'codex', cwd, { persist: false })
    gate.prepare('run-oldest-durable', 'codex', cwd)
    for (let i = 0; i < 4_200; i += 1) {
      gate.prepare(`run-pressure-${i}`, 'codex', cwd)
    }
    writeFileSync(join(cwd, '.codex', 'config.toml'), '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2"]\n')

    expect(gate.hasAuthorizationBaseline(wakeKey, 'codex', cwd)).toBe(true)
    expect(gate.verify(wakeKey, 'codex', cwd, { requireBaseline: true }).ok).toBe(false)
    expect(gate.verify('delegation-first-run', 'codex', cwd, { requireBaseline: true }).ok).toBe(false)
    expect(gate.verify('run-oldest-durable', 'codex', cwd, { requireBaseline: true }).ok).toBe(false)
    expect(saved.has('run-oldest-durable')).toBe(true)
    expect(saved.has(wakeKey)).toBe(false)

    writeFileSync(join(cwd, '.codex', 'config.toml'), '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
    expect(gate.verify(wakeKey, 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })
    expect(gate.verify('delegation-first-run', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })
    expect(gate.verify('run-oldest-durable', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })
  })

  it('F10: reclaims process-local baselines on release or delete and ignores releases from superseded preparations', () => {
    const { cwd } = codexWorkspace()
    const saved = new Map<string, AuthorityTrustBaselineRecord>()
    const store: AuthorityTrustBaselineStore = {
      load: (runId) => {
        const record = saved.get(runId)
        return record ? { state: 'found', record } : { state: 'missing' }
      },
      save: (runId, record) => {
        if (runId.startsWith('delegation-wake:')) return false
        saved.set(runId, record)
        return true
      },
      delete: (runId) => { saved.delete(runId) }
    }
    const gate = new AuthorityMcpTrustGate({ baselineStore: store })
    const release = gate.prepare('delegation-wake:rollback', 'codex', cwd)
    expect(typeof release).toBe('function')
    release!()
    expect(gate.hasAuthorizationBaseline('delegation-wake:rollback', 'codex', cwd)).toBe(false)
    expect(gate.verify('delegation-wake:rollback', 'codex', cwd, { requireBaseline: true }).ok).toBe(false)

    gate.prepare('delegation-wake:deleted', 'codex', cwd)
    gate.delete('delegation-wake:deleted')
    expect(gate.hasAuthorizationBaseline('delegation-wake:deleted', 'codex', cwd)).toBe(false)

    const staleRelease = gate.prepare('delegation-wake:retoken', 'codex', cwd)
    gate.delete('delegation-wake:retoken')
    gate.prepare('delegation-wake:retoken', 'codex', cwd)
    staleRelease!()
    expect(gate.verify('delegation-wake:retoken', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })

    const durableRelease = gate.prepare('run-durable-retoken', 'codex', cwd)
    for (let i = 0; i < 4_200; i += 1) gate.prepare(`run-durable-pressure-${i}`, 'codex', cwd)
    expect(gate.verify('run-durable-retoken', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })
    expect(saved.has('run-durable-retoken')).toBe(true)
    durableRelease!()
    expect(saved.has('run-durable-retoken')).toBe(true)
    expect(gate.verify('run-durable-retoken', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })
  })

  it('F10: keeps an ordinary baseline whose save fails process-local, rejects drift, and reclaims it on release without touching a newer preparation', () => {
    const { cwd } = codexWorkspace()
    const seen: Array<{ runId: string; present: boolean }> = []
    const gate = new AuthorityMcpTrustGate({
      onLocalBaseline: (runId, present) => { seen.push({ runId, present }) },
      baselineStore: {
        load: () => ({ state: 'missing' }),
        save: (runId) => {
          if (runId === 'run-ordinary-save-fail') throw new Error('disk unavailable')
          return false
        },
        delete: () => {}
      }
    })
    const release = gate.prepare('run-ordinary-save-fail', 'codex', cwd)
    expect(typeof release).toBe('function')
    for (let i = 0; i < 4_200; i += 1) gate.prepare(`run-ordinary-save-pressure-${i}`, 'codex', cwd)
    expect(seen).toContainEqual({ runId: 'run-ordinary-save-fail', present: true })

    writeFileSync(join(cwd, '.codex', 'config.toml'), '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2"]\n')
    const drift = gate.verify('run-ordinary-save-fail', 'codex', cwd, { requireBaseline: true })
    expect(drift.ok).toBe(false)
    if (!drift.ok) expect(drift.detail).toContain('授权后发生变化')
    writeFileSync(join(cwd, '.codex', 'config.toml'), '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')

    release!()
    expect(seen).toContainEqual({ runId: 'run-ordinary-save-fail', present: false })
    expect(gate.hasAuthorizationBaseline('run-ordinary-save-fail', 'codex', cwd)).toBe(false)

    const staleRelease = gate.prepare('run-ordinary-retoken', 'codex', cwd)
    gate.delete('run-ordinary-retoken')
    gate.prepare('run-ordinary-retoken', 'codex', cwd)
    staleRelease!()
    expect(gate.verify('run-ordinary-retoken', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })
  })

  it('keeps a copied wake baseline process-local when the source authorization baseline is process-local', () => {
    const { cwd } = codexWorkspace()
    const saved = new Map<string, AuthorityTrustBaselineRecord>()
    const store: AuthorityTrustBaselineStore = {
      load: (runId) => {
        const record = saved.get(runId)
        return record ? { state: 'found', record } : { state: 'missing' }
      },
      save: (runId, record) => {
        saved.set(runId, record)
        return true
      },
      delete: (runId) => { saved.delete(runId) }
    }
    const gate = new AuthorityMcpTrustGate({ baselineStore: store })
    gate.prepareIfAbsent('delegation-first-run', 'codex', cwd, { persist: false })
    const release = gate.copyAuthorizationBaseline('delegation-first-run', 'bg-wake-local', 'codex', cwd)
    expect(typeof release).toBe('function')
    expect(saved.has('bg-wake-local')).toBe(false)
    expect(gate.verify('bg-wake-local', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })

    const restarted = new AuthorityMcpTrustGate({ baselineStore: store })
    expect(restarted.verify('bg-wake-local', 'codex', cwd, { requireBaseline: true }).ok).toBe(false)
    release!()
    expect(gate.hasAuthorizationBaseline('bg-wake-local', 'codex', cwd)).toBe(false)
    expect(saved.has('bg-wake-local')).toBe(false)
  })

  it('retries persisting a copied wake baseline after a transient save failure and releases it on rollback', () => {
    const { cwd } = codexWorkspace()
    const saved = new Map<string, AuthorityTrustBaselineRecord>()
    let failing = true
    const store: AuthorityTrustBaselineStore = {
      load: (runId) => {
        const record = saved.get(runId)
        return record ? { state: 'found', record } : { state: 'missing' }
      },
      save: (runId, record) => {
        if (runId === 'bg-wake-retry' && failing) throw new Error('sqlite_busy')
        saved.set(runId, record)
        return true
      },
      delete: (runId) => { saved.delete(runId) }
    }
    const gate = new AuthorityMcpTrustGate({ baselineStore: store })
    gate.prepare('run-answered-durable', 'codex', cwd)
    gate.copyAuthorizationBaseline('run-answered-durable', 'bg-wake-retry', 'codex', cwd)
    expect(saved.has('bg-wake-retry')).toBe(false)
    expect(gate.verify('bg-wake-retry', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })

    failing = false
    const retried = gate.copyAuthorizationBaseline('run-answered-durable', 'bg-wake-retry', 'codex', cwd)
    expect(saved.has('bg-wake-retry')).toBe(true)
    expect(gate.verify('bg-wake-retry', 'codex', cwd, { requireBaseline: true })).toEqual({ ok: true })
    retried!()
    expect(saved.has('bg-wake-retry')).toBe(false)
    expect(gate.verify('bg-wake-retry', 'codex', cwd, { requireBaseline: true }).ok).toBe(false)
  })
})
