import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { APP_DIRS, evaluateAppImportBoundary, scanAppImportBoundary } from './app-import-boundary.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const ALLOWLIST = join(REPO_ROOT, 'scripts/app-import-boundary-allowlist.json')

function withTempRepo(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'scry-app-boundary-test-'))
  try {
    mkdirSync(join(dir, 'src/main'), { recursive: true })
    mkdirSync(join(dir, 'src/cli'), { recursive: true })
    mkdirSync(join(dir, 'src/daemon'), { recursive: true })
    mkdirSync(join(dir, 'src/core/turn-recorder'), { recursive: true })
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('W23 S3: App must not import src/core/turn-recorder or src/cli', () => {
  it('keeps the real App tree on an empty allowlist (S5 removes the last entry)', () => {
    const allowlist = JSON.parse(readFileSync(ALLOWLIST, 'utf8')) as { violations: string[] }
    const violations = scanAppImportBoundary(REPO_ROOT, APP_DIRS)

    expect(allowlist.violations).toEqual([])
    expect(violations).toEqual([])
    expect(evaluateAppImportBoundary(violations, allowlist).ok).toBe(true)
  })

  it('negative control: flags a relative value import that lands in the recorder core', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/core/turn-recorder/io.ts'), 'export const writeJson = 1\n')
      writeFileSync(join(dir, 'src/main/app.ts'), "import { writeJson } from '../core/turn-recorder/io'\nexport const value = writeJson\n")
      const violations = scanAppImportBoundary(dir, APP_DIRS)
      expect(violations).toEqual(['src/main/app.ts -> src/core/turn-recorder/io.ts'])
      expect(evaluateAppImportBoundary(violations, { violations: [] }).ok).toBe(false)
    })
  })

  it('negative control: flags the .js specifier form this repo writes for TypeScript sources', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/cli/mcpguard-core.ts'), 'export const scan = 1\n')
      writeFileSync(join(dir, 'src/main/mcp.ts'), "import { scan } from '../cli/mcpguard-core.js'\nexport const value = scan\n")
      expect(scanAppImportBoundary(dir, APP_DIRS)).toEqual(['src/main/mcp.ts -> src/cli/mcpguard-core.ts'])
    })
  })

  it('negative control: flags type-only, dynamic and require forms too', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/core/turn-recorder/store.ts'), 'export type RecorderRow = { id: string }\n')
      writeFileSync(
        join(dir, 'src/daemon/types.ts'),
        "import type { RecorderRow } from '../core/turn-recorder/store'\n" +
          "export const load = () => import('../core/turn-recorder/store')\n" +
          "export const legacy = () => require('../core/turn-recorder/store')\n" +
          'export type Row = RecorderRow\n'
      )
      expect(scanAppImportBoundary(dir, APP_DIRS)).toEqual(['src/daemon/types.ts -> src/core/turn-recorder/store.ts'])
    })
  })

  it('negative control: flags a side-effect import with no binding', () => {
    // `import './x'` executes the target without naming anything; it must not slip past the gate.
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/core/turn-recorder/recorder.ts'), 'export const run = 1\n')
      writeFileSync(join(dir, 'src/main/boot.ts'), "import '../core/turn-recorder/recorder.js'\nexport const ready = true\n")
      expect(scanAppImportBoundary(dir, APP_DIRS)).toEqual(['src/main/boot.ts -> src/core/turn-recorder/recorder.ts'])
    })
  })

  it('negative control: flags template-literal dynamic import and import-equals-require', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/core/turn-recorder/recorder.ts'), 'export const run = 1\n')
      writeFileSync(join(dir, 'src/cli/scry.ts'), 'export const main = 1\n')
      writeFileSync(
        join(dir, 'src/main/late.ts'),
        'export const load = () => import(`../core/turn-recorder/recorder.js`)\n'
      )
      writeFileSync(join(dir, 'src/daemon/legacy.ts'), "import legacy = require('../cli/scry.js')\nexport const value = legacy\n")
      expect(scanAppImportBoundary(dir, APP_DIRS)).toEqual([
        'src/daemon/legacy.ts -> src/cli/scry.ts',
        'src/main/late.ts -> src/core/turn-recorder/recorder.ts'
      ])
    })
  })

  it('checks test, bench and fixture files too: App tests exercise the App\'s own code', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/core/turn-recorder/io.ts'), 'export const writeJson = 1\n')
      writeFileSync(join(dir, 'src/main/app.test.ts'), "import { writeJson } from '../core/turn-recorder/io'\nexport const value = writeJson\n")
      writeFileSync(join(dir, 'src/main/app.bench.ts'), "import { writeJson } from '../core/turn-recorder/io'\nexport const value = writeJson\n")
      expect(scanAppImportBoundary(dir, APP_DIRS).sort()).toEqual([
        'src/main/app.bench.ts -> src/core/turn-recorder/io.ts',
        'src/main/app.test.ts -> src/core/turn-recorder/io.ts'
      ])
    })
  })

  it('fails on a stale allowlist entry so the list can only shrink', () => {
    const evaluation = evaluateAppImportBoundary([], { violations: ['src/main/gone.ts -> src/cli/mcpguard-core.ts'] })
    expect(evaluation.ok).toBe(false)
    expect(evaluation.staleAllowlistEntries).toEqual(['src/main/gone.ts -> src/cli/mcpguard-core.ts'])
  })
})