import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { dependencyInputs, verifyInstallation } from './dependency-inputs'

let root: string
async function put(path: string, value: unknown) {
  await writeFile(join(root, path), typeof value === 'string' ? value : JSON.stringify(value))
}
const project = { require: { 'org/pkg': '^1' }, autoload: { files: ['bootstrap.php'], 'psr-4': { 'Local\\': 'src/' } } }
const staticMap = String.raw`<?php
public static $files = array (
    'fc6e0e282080f47e6cd4d57391b4ad99' => __DIR__ . '/../..' . '/bootstrap.php',
);
public static $prefixDirsPsr4 = array (
    'Local\\' =>
    array (
        0 => __DIR__ . '/../..' . '/src',
    ),
);
`
const maps = "vendor/composer/"
const check = async () => verifyInstallation(join(root, 'vendor'), await dependencyInputs(root))

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'scry-composer-maps-')))
  await mkdir(join(root, maps), { recursive: true })
  await mkdir(join(root, 'vendor/org/pkg'), { recursive: true })
  const pkg = { name: 'org/pkg', version: '1.0.0' }
  await put('composer.json', project)
  await put('composer.lock', { 'content-hash': '0d72a951f4b71c00b8bbda2009083ebc', packages: [pkg] })
  await put('vendor/org/pkg/composer.json', pkg)
  await put(maps + 'installed.json', { packages: [pkg] })
  await put('bootstrap.php', '<?php\n')
  await put('vendor/autoload.php', '<?php\n')
  for (const name of ['ClassLoader', 'autoload_real', 'autoload_classmap', 'autoload_namespaces', 'installed', 'InstalledVersions'])
    await put(maps + name + '.php', '<?php\n')
  await put(maps + 'autoload_files.php',
    "<?php\n    'fc6e0e282080f47e6cd4d57391b4ad99' => $baseDir . '/bootstrap.php',\n")
  await put(maps + 'autoload_psr4.php', "<?php\n    'Local\\\\' => array($baseDir . '/src'),\n")
  await put(maps + 'autoload_static.php', staticMap)
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('requires the current root autoload files even if the dependency lock is unchanged', async () => {
  await check()
  await put('replacement.php', '<?php')
  await put('composer.json', { ...project, autoload: { ...project.autoload, files: ['replacement.php'] } })
  await expect(check()).rejects.toMatchObject({ reason: 'mismatch' })
})

it('rejects stale static maps, missing files and outdated namespace mappings', async () => {
  await put(maps + 'autoload_static.php', staticMap.replace('/bootstrap.php', '/old.php'))
  await expect(check()).rejects.toMatchObject({ reason: 'mismatch' })
  await put(maps + 'autoload_static.php', staticMap)
  await put('composer.json', { ...project, autoload: { ...project.autoload, 'psr-4': { 'Next\\': 'src/' } } })
  await expect(check()).rejects.toMatchObject({ reason: 'mismatch' })
  await put('composer.json', project)
  await rm(join(root, 'bootstrap.php'))
  await expect(check()).rejects.toMatchObject({ reason: 'mismatch' })
})
