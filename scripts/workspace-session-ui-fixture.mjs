import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { contextFixture } from './diff-workbench-ui.mjs'
import { electronDevLayout, packagedAppLayout } from './packaged-app-layout.mjs'

export const sampleEntry = 'node_modules/sample-lib/index.js'

function seedInstalledDependency(workspace) {
  const root = { name: 'fixture', version: '1.0.0', dependencies: { 'sample-lib': '1.0.0' } }
  const packages = { 'node_modules/sample-lib': {
    version: '1.0.0', resolved: 'https://registry.npmjs.org/sample-lib/-/sample-lib-1.0.0.tgz',
    integrity: 'sha512-' + Buffer.alloc(64, 1).toString('base64')
  } }
  const lock = { name: root.name, version: root.version, lockfileVersion: 3, requires: true, packages }
  mkdirSync(join(workspace, 'node_modules/sample-lib'), { recursive: true })
  const writeJson = (path, value) => writeFileSync(join(workspace, path), JSON.stringify(value))
  writeJson('package.json', root)
  writeJson('package-lock.json', { ...lock, packages: { '': root, ...packages } })
  writeJson('node_modules/.package-lock.json', lock)
  writeJson('node_modules/sample-lib/package.json', { name: 'sample-lib', version: '1.0.0' })
  const archive = join(packagedAppLayout(electronDevLayout().appPath).resources, 'default_app.asar')
  writeFileSync(join(workspace, 'node_modules/sample-lib/default_app.asar'), readFileSync(archive))
  writeFileSync(join(workspace, sampleEntry), 'module.exports = 1\n')
}

export function prepareWorkspaceSessionFixture({ workspace, temp, git }) {
  if (!existsSync(join(workspace, '.git'))) git(workspace, 'init', '-b', 'main')
  writeFileSync(join(workspace, '.gitignore'), '.scry/\nnode_modules/\n')
  seedInstalledDependency(workspace)
  writeFileSync(join(workspace, 'scry.config.json'), JSON.stringify({ schemaVersion: 1, workspaceId: 'workspace-ui-fixture' }))
  writeFileSync(join(workspace, 'workspace-baseline.txt'), 'baseline\n')
  writeFileSync(join(workspace, 'workbench-context.ts'), contextFixture())
  git(workspace, 'add', '--all')
  git(workspace, 'commit', '--allow-empty', '-m', 'workspace selection fixture')
  git(workspace, 'branch', '-M', 'main')
  git(workspace, 'branch', 'workspace-feature')
  const head = git(workspace, 'rev-parse', 'HEAD')
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'update-ref', '--stdin'], {
    cwd: workspace,
    input: [
      `create refs/remotes/origin/main ${head}\n`,
      ...Array.from({ length: 150 }, (_, index) => `create refs/heads/fixture/ref-${String(index).padStart(3, '0')} ${head}\n`)
    ].join('')
  })
  const existing = join(temp, 'existing worktree with spaces')
  git(workspace, 'worktree', 'add', '-b', 'existing-feature', existing, 'main')
  return realpathSync(existing)
}
