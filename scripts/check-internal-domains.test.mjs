import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { EXEMPT_PATHS, scanTrackedFiles } from './check-internal-domains.mjs'

const roots = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function initFixtureRepo(files) {
  const root = mkdtempSync(join(tmpdir(), 'scry-internal-domains-'))
  roots.push(root)
  execFileSync('git', ['init', '-q'], { cwd: root })
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = join(root, relPath)
    mkdirSync(join(fullPath, '..'), { recursive: true })
    writeFileSync(fullPath, content)
  }
  execFileSync('git', ['add', '.'], { cwd: root })
  return root
}

describe('check-internal-domains', () => {
  it('exempts only the checker script and its test', () => {
    expect([...EXEMPT_PATHS].sort()).toEqual([
      'scripts/check-internal-domains.mjs',
      'scripts/check-internal-domains.test.mjs'
    ])
  })

  it('passes when tracked files contain only public or placeholder domains', () => {
    const root = initFixtureRepo({
      'README.md': 'Use https://registry.example.invalid/ and https://github.com/bingjiang0611/scry.\n',
      'scripts/check-internal-domains.mjs': 'alibaba-inc.com\n',
      'scripts/check-internal-domains.test.mjs': 'registry.anpm.alibaba-inc.com\n'
    })
    const result = scanTrackedFiles(root)
    expect(result.checked).toBe(1)
    expect(result.violations).toEqual([])
  })

  it('fails when any non-exempt tracked file contains an internal domain', () => {
    const root = initFixtureRepo({
      'docs/release.md': 'registry: https://registry.anpm.alibaba-inc.com/\n',
      'src/link.ts': 'export const u = "https://work.alibaba-inc.com/task/1"\n'
    })
    const result = scanTrackedFiles(root)
    expect(result.violations).toEqual([
      { file: 'docs/release.md', line: 1, domain: 'registry.anpm.alibaba-inc.com' },
      { file: 'src/link.ts', line: 1, domain: 'work.alibaba-inc.com' }
    ])

    let exitCode = 0
    let stderr = ''
    try {
      execFileSync(process.execPath, ['scripts/check-internal-domains.mjs', root], {
        cwd: process.cwd(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch (error) {
      exitCode = error.status
      stderr = String(error.stderr ?? '')
    }
    expect(exitCode).toBe(1)
    expect(stderr).toContain('docs/release.md:1: registry.anpm.alibaba-inc.com')
    expect(stderr).toContain('src/link.ts:1: work.alibaba-inc.com')
  })

  it('ignores binary files safely', () => {
    const root = initFixtureRepo({
      'assets/sample.bin': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, ...Buffer.from('alibaba-inc.com')])
    })
    const result = scanTrackedFiles(root)
    expect(result.violations).toEqual([])
  })
})
