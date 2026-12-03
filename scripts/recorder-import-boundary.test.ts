import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { RECORDER_DIRS, evaluateRecorderImportBoundary, scanRecorderImportBoundary } from './recorder-import-boundary.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const ALLOWLIST = join(REPO_ROOT, 'scripts/recorder-import-boundary-allowlist.json')

function withTempRepo(run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), 'scry-recorder-boundary-test-'))
  try {
    for (const sub of ['src/main', 'src/shared', 'src/cli', 'src/core/turn-recorder', 'src/test-support', 'scripts', 'packages/turn-recorder-cli/dist/cli']) {
      mkdirSync(join(dir, sub), { recursive: true })
    }
    run(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const scan = (dir: string): string[] => scanRecorderImportBoundary(dir, RECORDER_DIRS)

describe('W24 S1: the recorder must not import App code or npm packages', () => {
  it('finds no import that leaves the recorder, with an empty allowlist', () => {
    const allowlist = JSON.parse(readFileSync(ALLOWLIST, 'utf8')) as { violations: string[] }

    expect(scanRecorderImportBoundary(REPO_ROOT, RECORDER_DIRS)).toEqual([])
    expect(allowlist.violations).toEqual([])
  })

  it('negative control: flags a relative import that lands in App code', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/shared/trace.ts'), 'export const trace = 1\n')
      writeFileSync(join(dir, 'src/core/turn-recorder/store.ts'), "import { trace } from '../../shared/trace'\nexport const value = trace\n")
      const violations = scan(dir)
      expect(violations).toEqual(['src/core/turn-recorder/store.ts -> src/shared/trace.ts'])
      expect(evaluateRecorderImportBoundary(violations, { violations: [] }).ok).toBe(false)
    })
  })

  it('negative control: flags the .js specifier form this repo writes for TypeScript sources', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/main/normalize.ts'), 'export const normalize = 1\n')
      writeFileSync(join(dir, 'src/cli/scry.ts'), "import { normalize } from '../main/normalize.js'\nexport const value = normalize\n")
      expect(scan(dir)).toEqual(['src/cli/scry.ts -> src/main/normalize.ts'])
    })
  })

  it('negative control: flags type-only, dynamic, require, side-effect and template-literal forms', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/shared/provider.ts'), 'export type ProviderId = string\n')
      writeFileSync(join(dir, 'src/shared/runtime.ts'), 'export const runtime = 1\n')
      writeFileSync(
        join(dir, 'src/core/turn-recorder/types.ts'),
        "import type { ProviderId } from '../../shared/provider.js'\n" +
          "export const load = () => import('../../shared/provider.js')\n" +
          "export const legacy = () => require('../../shared/provider.js')\n" +
          'export type Id = ProviderId\n'
      )
      writeFileSync(join(dir, 'src/core/turn-recorder/boot.ts'), "import '../../shared/runtime.js'\nexport const ready = true\n")
      writeFileSync(join(dir, 'src/cli/late.ts'), 'export const load = () => import(`../shared/runtime.js`)\n')
      writeFileSync(join(dir, 'src/cli/legacy.ts'), "import legacy = require('../shared/runtime.js')\nexport const value = legacy\n")
      expect(scan(dir)).toEqual([
        'src/cli/late.ts -> src/shared/runtime.ts',
        'src/cli/legacy.ts -> src/shared/runtime.ts',
        'src/core/turn-recorder/boot.ts -> src/shared/runtime.ts',
        'src/core/turn-recorder/types.ts -> src/shared/provider.ts'
      ])
    })
  })

  it('checks tests, benches and fixtures too, including the shared test support', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/test-support/isolated-env.ts'), 'export const isolatedEnv = 1\n')
      writeFileSync(join(dir, 'src/core/turn-recorder/daemon.test.ts'), "import { isolatedEnv } from '../../test-support/isolated-env'\nexport const value = isolatedEnv\n")
      writeFileSync(join(dir, 'src/core/turn-recorder/daemon.bench.ts'), "import { isolatedEnv } from '../../test-support/isolated-env'\nexport const value = isolatedEnv\n")
      expect(scan(dir)).toEqual([
        'src/core/turn-recorder/daemon.bench.ts -> src/test-support/isolated-env.ts',
        'src/core/turn-recorder/daemon.test.ts -> src/test-support/isolated-env.ts'
      ])
    })
  })

  it('allows imports inside the recorder, Node built-ins, and the built package', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/core/turn-recorder/io.ts'), "import { readFile } from 'node:fs/promises'\nimport path from 'path'\nexport const value = [readFile, path]\n")
      writeFileSync(join(dir, 'src/cli/scry.ts'), "import { value } from '../core/turn-recorder/io.js'\nexport const main = value\n")
      writeFileSync(join(dir, 'packages/turn-recorder-cli/dist/cli/scry.js'), 'export const main = 1\n')
      writeFileSync(join(dir, 'scripts/recorder-bench.mjs'), "import { main } from '../packages/turn-recorder-cli/dist/cli/scry.js'\nimport './recorder-bench-fixtures.mjs'\nexport const value = main\n")
      writeFileSync(join(dir, 'scripts/recorder-bench-fixtures.mjs'), 'export const fixtures = 1\n')
      expect(scan(dir)).toEqual([])
    })
  })

  it('flags npm packages in production code and allows only vitest and esbuild in tests', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/core/turn-recorder/store.ts'), "import { z } from 'zod'\nimport { describe } from 'vitest'\nexport const value = [z, describe]\n")
      writeFileSync(join(dir, 'src/core/turn-recorder/store.test.ts'), "import { describe } from 'vitest'\nimport { build } from 'esbuild'\nimport parser from '@scope/parser/deep'\nexport const value = [describe, build, parser]\n")
      expect(scan(dir)).toEqual([
        'src/core/turn-recorder/store.test.ts -> npm:@scope/parser',
        'src/core/turn-recorder/store.ts -> npm:vitest',
        'src/core/turn-recorder/store.ts -> npm:zod'
      ])
    })
  })

  it('treats the recorder test support directory as test code', () => {
    withTempRepo((dir) => {
      mkdirSync(join(dir, 'src/core/turn-recorder/test-support'), { recursive: true })
      writeFileSync(join(dir, 'src/core/turn-recorder/test-support/home.ts'), "import { afterAll } from 'vitest'\nimport { z } from 'zod'\nexport const value = [afterAll, z]\n")
      expect(scan(dir)).toEqual(['src/core/turn-recorder/test-support/home.ts -> npm:zod'])
    })
  })

  it('scans the scripts that move with the CLI and leaves App scripts alone', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/shared/turn-record.ts'), 'export const validate = 1\n')
      writeFileSync(join(dir, 'scripts/recorder-engine-bench.mjs'), "import { validate } from '../src/shared/turn-record.js'\nexport const value = validate\n")
      writeFileSync(join(dir, 'scripts/cli-summary.mjs'), "const record = await import(join(root, 'packages/turn-recorder-cli/dist/shared/turn-record.js'))\nexport const value = record\n")
      writeFileSync(join(dir, 'scripts/app-smoke.mjs'), "import { validate } from '../src/shared/turn-record.js'\nexport const value = validate\n")
      expect(scan(dir)).toEqual([
        'scripts/cli-summary.mjs -> dist-path:packages/turn-recorder-cli/dist/shared/turn-record.js',
        'scripts/recorder-engine-bench.mjs -> src/shared/turn-record.ts'
      ])
    })
  })

  it('does not read a command-line flag as an import', () => {
    withTempRepo((dir) => {
      writeFileSync(join(dir, 'src/core/turn-recorder/host-process.ts'), "export const flags = new Set(['--require', '--import', '--loader'])\n")
      expect(scan(dir)).toEqual([])
    })
  })

  it('fails on a stale allowlist entry so the list can only shrink', () => {
    const stale = 'src/cli/gone.ts -> src/shared/trace.ts'
    const evaluation = evaluateRecorderImportBoundary([], { violations: [stale] })
    expect(evaluation.ok).toBe(false)
    expect(evaluation.staleAllowlistEntries).toEqual([stale])
  })
})
