import { describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isolatedOpenCodeChildEnv, openCodeSessionNpmEnv } from './opencode-server'

async function installPlugin(installDir: string, version: string): Promise<void> {
  const dir = join(installDir, 'node_modules', '@opencode-ai', 'plugin')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: '@opencode-ai/plugin', version }))
}

async function sessionRoots(): Promise<{ root: string; install: string }> {
  const root = await mkdtemp(join(tmpdir(), 'oc-npm-'))
  const install = join(root, 'install')
  await mkdir(install, { recursive: true })
  return { root, install }
}

describe('OpenCode npm install reuse', () => {
  it('reads a warm install offline instead of resolving it over the network again', async () => {
    const { root, install } = await sessionRoots()
    await installPlugin(install, '1.19.6')
    const env = await openCodeSessionNpmEnv(root, install, '1.19.6')
    expect(env.npm_config_cache).toBe(join(root, 'npm-cache'))
    expect(env.npm_config_offline).toBe('true')
  })

  it('falls back to the registry when the installed plugin does not match the running CLI', async () => {
    const { root, install } = await sessionRoots()
    await installPlugin(install, '1.19.5')
    const env = await openCodeSessionNpmEnv(root, install, '1.19.6')
    expect(env.npm_config_offline).toBeUndefined()
    expect(env.npm_config_prefer_offline).toBe('true')
  })

  it('falls back to the registry when the install tree is empty', async () => {
    const { root, install } = await sessionRoots()
    const env = await openCodeSessionNpmEnv(root, install, '1.19.6')
    expect(env.npm_config_offline).toBeUndefined()
  })

  it('carries the npm settings into the isolated child environment', () => {
    const env = isolatedOpenCodeChildEnv(
      {},
      '/root',
      '/root/safe-config.json',
      '/root/config',
      '{}',
      'password',
      undefined,
      undefined,
      undefined,
      undefined,
      { npm_config_offline: 'true' }
    )
    expect(env.npm_config_offline).toBe('true')
  })
})