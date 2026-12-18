import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  BUNDLED_PROVIDER_COMPATIBILITY,
  MANIFEST_RETRY_MS,
  MANIFEST_TTL_MS,
  ProviderCompatibilityStore
} from './provider-compatibility-manifest'
import { parseCompatibilityManifest, type ProviderCompatibilityManifest } from '../shared/provider-compatibility'

const remote: ProviderCompatibilityManifest = {
  schemaVersion: 1,
  updatedAt: '2030-01-01T00:00:00.000Z',
  policies: [{ provider: 'codex', recommendedRange: '>=9.0.0', rules: [{ range: '>=9.0.0', status: 'supported' }] }]
}

const response = (body: unknown, ok = true, status = 200): Response => ({
  ok,
  status,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body))
}) as Response

async function workdir(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'scry-manifest-'))
}

describe('内置兼容性策略', () => {
  it('自身通过严格校验（发布前就能发现写坏的内置表）', () => {
    expect(parseCompatibilityManifest(JSON.parse(JSON.stringify(BUNDLED_PROVIDER_COMPATIBILITY))))
      .toEqual(BUNDLED_PROVIDER_COMPATIBILITY)
  })

  it('未声明的 Provider 解析为 unknown，不冒充已验证', () => {
    const store = new ProviderCompatibilityStore({ scryVersion: '0.2.186' })
    expect(store.advisory('claude', '1.0.0').status).toBe('unknown')
    expect(store.advisory('codex', 'codex-cli 0.160.1').status).toBe('supported')
  })

  it('antigravity 已声明的区间 supported；更新或更旧但未声明的版本不冒充结论', () => {
    const store = new ProviderCompatibilityStore({ scryVersion: '0.2.250' })
    const pinned = store.advisory('antigravity', '1.5.12')
    expect(pinned.status).toBe('supported')
    expect(pinned.recommendedRange).toBe('>=1.5.12 <1.6.0')
    expect(store.advisory('antigravity', '1.5.13').status).toBe('supported')
    expect(store.advisory('antigravity', '1.5.31').status).toBe('supported')
    expect(store.advisory('antigravity', '1.6.0').status).toBe('unknown')
    expect(store.advisory('antigravity', '1.5.1').status).toBe('unsupported')
  })

  it('qoder 只声明 1.1.93、1.1.113 和 1.1.114 为已验证版本，其余版本为 unknown', () => {
    const store = new ProviderCompatibilityStore({ scryVersion: '0.2.252' })
    const at = (version: string) => store.advisory('qoder', version)
    expect(at('1.1.93')).toMatchObject({
      status: 'supported',
      recommendedRange: '1.1.93 || 1.1.113 || 1.1.114',
      matchedRange: '1.1.93 || 1.1.113 || 1.1.114'
    })
    expect(at('1.1.113').status).toBe('supported')
    expect(at('1.1.114').status).toBe('supported')
    for (const version of ['1.1.92', '1.1.100', '1.1.60', '1.1.115', '1.1.150', '1.2.0']) {
      const advisory = at(version)
      expect(advisory.status).toBe('unknown')
      expect(advisory.recommendedRange).toBe('1.1.93 || 1.1.113 || 1.1.114')
      expect(advisory.matchedRange).toBeNull()
    }
    expect(BUNDLED_PROVIDER_COMPATIBILITY.updatedAt).toBe('2026-12-18T15:30:00.000Z')
  })

  it('opencode 只声明 2.2.6 为已验证版本，其他 v2 版本为 unknown', () => {
    const store = new ProviderCompatibilityStore({ scryVersion: '0.2.253' })
    expect(store.advisory('opencode', '2.2.6')).toMatchObject({ status: 'supported', recommendedRange: '2.2.6' })
    expect(store.advisory('opencode', '2.2.7').status).toBe('unknown')
    expect(store.advisory('opencode', '2.3.0').status).toBe('unknown')
  })

  it('比已验证版本更新的 CLI 是 unknown，不是要提示的 unsupported', () => {
    const store = new ProviderCompatibilityStore({ scryVersion: '0.5.2' })
    for (const [provider, version] of [
      ['codex', '0.177.3'],
      ['pi', '1.2.0'],
      ['opencode', '2.3.0'],
      ['qoder', '1.1.91']
    ] as const) {
      expect(['supported', 'unknown']).toContain(store.advisory(provider, version).status)
    }
    expect(store.advisory('codex', '0.177.3').status).toBe('unknown')
  })
})

describe('remote > 磁盘缓存 > 内置', () => {
  it('没有配置远端地址时不发请求，只用内置策略', async () => {
    let calls = 0
    const store = new ProviderCompatibilityStore({
      scryVersion: '0.2.186',
      fetchImpl: async () => { calls += 1; return response(remote) }
    })
    expect(await store.refresh()).toEqual({ outcome: 'kept', reason: 'not_configured' })
    expect(calls).toBe(0)
    expect(store.source).toBe('bundled')
  })

  it('远端更新则采用并写入磁盘缓存', async () => {
    const dir = await workdir()
    const cachePath = join(dir, 'manifest.json')
    const store = new ProviderCompatibilityStore({
      scryVersion: '0.2.186',
      cachePath,
      remoteUrl: 'https://example.invalid/manifest.json',
      fetchImpl: async () => response(remote)
    })
    expect(await store.refresh()).toEqual({ outcome: 'adopted', source: 'remote', updatedAt: remote.updatedAt })
    expect(store.source).toBe('remote')
    expect(store.advisory('codex', '9.1.0').status).toBe('supported')
    // 内置表里 9.1.0 没有任何规则，证明远端数据真的生效了
    expect(new ProviderCompatibilityStore({ scryVersion: '0.2.186' }).advisory('codex', '9.1.0').status).toBe('unknown')
    expect(parseCompatibilityManifest(JSON.parse(await readFile(cachePath, 'utf8')))).toEqual(remote)
  })

  it('TTL 内不重复拉取，失败后进入冷却期', async () => {
    let calls = 0
    let now = 1_000_000
    const store = new ProviderCompatibilityStore({
      scryVersion: '0.2.186',
      remoteUrl: 'https://example.invalid/manifest.json',
      now: () => now,
      fetchImpl: async () => { calls += 1; return response(remote) }
    })
    expect((await store.refresh()).outcome).toBe('adopted')
    now += MANIFEST_TTL_MS - 1
    expect(await store.refresh()).toEqual({ outcome: 'kept', reason: 'fresh' })
    expect(calls).toBe(1)
    now += 2
    expect((await store.refresh()).outcome).toBe('kept') // 同一份 updatedAt，不覆盖
    expect(calls).toBe(2)
  })

  it('拉取失败不改变已有策略，并在冷却期内不再重试', async () => {
    let calls = 0
    let now = 1_000_000
    const store = new ProviderCompatibilityStore({
      scryVersion: '0.2.186',
      remoteUrl: 'https://example.invalid/manifest.json',
      now: () => now,
      fetchImpl: async () => { calls += 1; throw new Error('network down') }
    })
    expect(await store.refresh()).toEqual({ outcome: 'failed', reason: 'network down' })
    expect(store.source).toBe('bundled')
    expect(store.advisory('codex', '0.160.1').status).toBe('supported')
    expect(await store.refresh()).toEqual({ outcome: 'kept', reason: 'cooldown' })
    expect(calls).toBe(1)
    now += MANIFEST_RETRY_MS
    expect((await store.refresh()).outcome).toBe('failed')
    expect(calls).toBe(2)
    expect(store.lastError).toBe('network down')
  })

  it('远端返回非法 manifest 时整体拒绝，保留内置策略', async () => {
    const store = new ProviderCompatibilityStore({
      scryVersion: '0.2.186',
      remoteUrl: 'https://example.invalid/manifest.json',
      fetchImpl: async () => response({ schemaVersion: 1, updatedAt: '2030-01-01T00:00:00.000Z', policies: [{ provider: 'codex', rules: [] }] })
    })
    expect((await store.refresh()).outcome).toBe('failed')
    expect(store.source).toBe('bundled')
  })

  it('HTTP 错误码与超大响应都算失败', async () => {
    const httpError = new ProviderCompatibilityStore({
      scryVersion: '0.2.186',
      remoteUrl: 'https://example.invalid/manifest.json',
      fetchImpl: async () => response(remote, false, 503)
    })
    expect(await httpError.refresh()).toEqual({ outcome: 'failed', reason: 'provider manifest HTTP 503' })
    const oversize = new ProviderCompatibilityStore({
      scryVersion: '0.2.186',
      remoteUrl: 'https://example.invalid/manifest.json',
      fetchImpl: async () => response('x'.repeat(256 * 1024 + 1))
    })
    expect(await oversize.refresh()).toEqual({ outcome: 'failed', reason: 'provider manifest exceeds size limit' })
  })

  it('拒绝非 HTTPS 地址', async () => {
    const store = new ProviderCompatibilityStore({
      scryVersion: '0.2.186',
      remoteUrl: 'http://example.invalid/manifest.json',
      fetchImpl: async () => response(remote)
    })
    expect(await store.refresh()).toEqual({ outcome: 'failed', reason: 'provider manifest URL must use HTTPS' })
  })

  it('磁盘缓存比内置新时启动即采用；缓存损坏按不存在处理', async () => {
    const dir = await workdir()
    const cachePath = join(dir, 'manifest.json')
    await writeFile(cachePath, JSON.stringify(remote), 'utf8')
    const store = new ProviderCompatibilityStore({ scryVersion: '0.2.186', cachePath })
    await store.hydrate()
    expect(store.source).toBe('cache')
    expect(store.advisory('codex', '9.1.0').status).toBe('supported')

    const brokenPath = join(dir, 'broken.json')
    await writeFile(brokenPath, '{not json', 'utf8')
    const fallback = new ProviderCompatibilityStore({ scryVersion: '0.2.186', cachePath: brokenPath })
    await fallback.hydrate()
    expect(fallback.source).toBe('bundled')
    expect(fallback.advisory('codex', '0.160.1').status).toBe('supported')
  })

  it('磁盘缓存比内置旧时不降级', async () => {
    const dir = await workdir()
    const cachePath = join(dir, 'manifest.json')
    await writeFile(cachePath, JSON.stringify({ ...remote, updatedAt: '2000-01-01T00:00:00.000Z' }), 'utf8')
    const store = new ProviderCompatibilityStore({ scryVersion: '0.2.186', cachePath })
    await store.hydrate()
    expect(store.source).toBe('bundled')
  })
})
