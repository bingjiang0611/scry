import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function put(file: string, data: string) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, data)
}

export function git(repo: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=bingjiang0611', '-c', 'user.email=307659028+bingjiang0611@users.noreply.github.com', ...args],
  { cwd: repo, encoding: 'utf8' })
}

export function initializePackage(repo: string, other: string) {
  const pkg = { name: 'scry', private: true, version: '1.0.0' }
  put(join(repo, 'package.json'), JSON.stringify({ ...pkg, scripts: { postinstall: 'node scripts/prepare-node-pty.mjs' } }))
  put(join(repo, 'package-lock.json'), JSON.stringify({ ...pkg, lockfileVersion: 3, packages: { '': pkg } }))
  put(join(repo, '.npmrc'), 'registry=https://registry.npmjs.org/\n')
  put(join(repo, 'scripts/prepare-node-pty.mjs'), `
    import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
    mkdirSync('node_modules/example', { recursive: true })
    mkdirSync('node_modules/electron', { recursive: true })
    writeFileSync('node_modules/electron/install.js', '')
    mkdirSync('node_modules/.bin', { recursive: true })
    if (process.env.npm_config_bin_links !== 'false') {
      for (const [bin, pkg] of Object.entries({ vitest: 'vitest', 'electron-vite': 'electron-vite', tsc: 'typescript', electron: 'electron' })) {
        mkdirSync('node_modules/' + pkg, { recursive: true })
        writeFileSync('node_modules/' + pkg + '/cli.js', '', { mode: 0o755 })
        symlinkSync('../' + pkg + '/cli.js', 'node_modules/.bin/' + bin)
      }
    }
    writeFileSync('node_modules/example/entry.js', 'clean')
    symlinkSync('example/entry.js', 'node_modules/tool')
  `)
  git(repo, 'init', '-b', 'main')
  git(repo, 'add', '.')
  git(repo, 'commit', '-m', 'Fixture')
  git(repo, 'worktree', 'add', '--quiet', '-b', 'other', other)
}
