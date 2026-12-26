import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { ensureElectronRuntimeDeps } from './abi.mjs'
import * as native from './native-probes.mjs'
import { registryDir, saveInstance } from './registry.mjs'

it('never reuses Electron package links from a previous checkout or installation', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'scry-abi-source-')))
  const modules = join(root, 'node_modules')
  const foreign = join(root, 'other', 'node_modules')
  const cached = () => ensureElectronRuntimeDeps(root, { autoRebuild: false })
  function install(at: string) {
    for (const name of ['better-sqlite3', 'node-pty', 'vitest']) {
      mkdirSync(join(at, name), { recursive: true })
      writeFileSync(join(at, name, 'binding'), 'fixture')
    }
  }

  // Keep the native versions and probes identical while replacing the installed tree.
  vi.spyOn(native, 'readAbiInputs').mockReturnValue({
    key: 'same-abi', runtime: process.execPath, version: '42.0.0', abi: '146',
    versions: { 'better-sqlite3': '1.0.0', 'node-pty': '1.0.0' }
  })
  vi.spyOn(native, 'probeRuntime').mockImplementation((runtime, cwd) => {
    const probe = (pkg: string) => ({
      status: 'ready' as const, abi: '146', error: null,
      bindingPath: realpathSync(join(cwd, 'node_modules', pkg, 'binding'))
    })
    return { runtime, abi: '146', betterSqlite3: probe('better-sqlite3'), nodePty: probe('node-pty') }
  })

  try {
    install(foreign)
    symlinkSync(foreign, modules)
    const shared = await ensureElectronRuntimeDeps(root)
    expect(realpathSync(join(shared, 'vitest'))).toBe(join(foreign, 'vitest'))
    const live = saveInstance(root, { id: 'shared-app', state: 'ready' })
    rmSync(modules)
    install(modules)
    await expect(cached()).rejects.toMatchObject({ code: 'electron_cache_not_ready' })
    await expect(ensureElectronRuntimeDeps(root)).rejects.toMatchObject({ code: 'active_instances' })
    saveInstance(root, { ...live, state: 'stopped' })
    const local = await ensureElectronRuntimeDeps(root)
    expect(realpathSync(join(local, 'vitest'))).toBe(join(modules, 'vitest'))
    expect(await cached()).toBe(local)

    renameSync(modules, join(root, 'previous'))
    install(modules)
    await expect(cached()).rejects.toMatchObject({ code: 'electron_cache_not_ready' })
    const refreshed = await ensureElectronRuntimeDeps(root)
    writeFileSync(join(dirname(refreshed), 'manifest.json'), '{}')
    await expect(cached()).rejects.toMatchObject({ code: 'electron_cache_not_ready' })
  } finally {
    vi.restoreAllMocks()
    rmSync(registryDir(root), { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})
