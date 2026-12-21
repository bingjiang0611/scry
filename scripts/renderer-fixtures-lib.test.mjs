import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  discoverFixtures,
  fixtureEntrySource,
  fixtureMatches,
  outputFileName,
  parseFixtureArgs,
  selectFixtures,
  themesFor
} from './renderer-fixtures-lib.mjs'

const roots = []

function fixtureRoot(files) {
  const root = mkdtempSync(join(tmpdir(), 'scry-fixtures-lib-'))
  roots.push(root)
  for (const [path, source] of Object.entries(files)) {
    const full = join(root, path)
    mkdirSync(join(full, '..'), { recursive: true })
    writeFileSync(full, source)
  }
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('fixture discovery', () => {
  it('discovers const exports beside components and builds stable ids', () => {
    const root = fixtureRoot({
      'src/renderer/components/primitives/Button.fixture.tsx': [
        "export const variants = defineFixture({ render: () => null })",
        "export const disabled = defineFixture({ render: () => null })"
      ].join('\n'),
      'src/renderer/components/Notice.fixture.tsx': "export const tones = defineFixture({ render: () => null })"
    })
    expect(discoverFixtures(root).map((fixture) => fixture.id)).toEqual([
      'Notice:tones',
      'primitives/Button:disabled',
      'primitives/Button:variants'
    ])
  })

  it('accepts typed fixture exports', () => {
    const root = fixtureRoot({
      'src/renderer/components/Typed.fixture.tsx': [
        "export const variants: RendererFixture = defineFixture({ render: () => null })",
        "export const inline: { render: () => null } = defineFixture({ render: () => null })",
        "export const multiline: {\n  render: () => null\n} = defineFixture({ render: () => null })",
        "export const satisfied = defineFixture({ render: () => null }) satisfies RendererFixture",
        "export const parenthesized = (defineFixture({ render: () => null }))",
        "export const asserted = defineFixture({ render: () => null }) as RendererFixture",
        'export const metadata = 1',
        'const hidden = defineFixture({ render: () => null })',
        'export const card = defineFixture({ render: () => null })'
      ].join('\n')
    })
    expect(discoverFixtures(root).map((fixture) => fixture.id)).toEqual([
      'Typed:asserted', 'Typed:card', 'Typed:inline', 'Typed:multiline', 'Typed:parenthesized', 'Typed:satisfied', 'Typed:variants'
    ])
  })

  it('imports fixture modules before global stylesheets', () => {
    const source = fixtureEntrySource([{ id: 'Notice:tones', exportName: 'tones', importPath: '/src/renderer/components/Notice.fixture.tsx' }])
    expect(source.indexOf("import * as fixture0")).toBeLessThan(source.indexOf("import '/src/renderer/styles.css'"))
  })

  it('fails loudly when a fixture file exports nothing', () => {
    const root = fixtureRoot({ 'src/renderer/components/Empty.fixture.tsx': 'export const nothing = 1\n' })
    expect(() => discoverFixtures(root)).toThrow('exports no defineFixture')
  })

  it('ignores a renderer without fixture files', () => {
    const root = fixtureRoot({ 'src/renderer/components/Button.tsx': 'export const Button = () => null\n' })
    expect(discoverFixtures(root)).toEqual([])
  })
})

describe('fixture selection', () => {
  const fixtures = [
    { id: 'primitives/Button:variants' },
    { id: 'primitives/Button:disabled' },
    { id: 'Notice:tones' }
  ]

  it('matches exact ids and wildcards', () => {
    expect(fixtureMatches(fixtures[0], 'primitives/Button:variants')).toBe(true)
    expect(fixtureMatches(fixtures[0], 'primitives/Button:*')).toBe(true)
    expect(fixtureMatches(fixtures[0], 'primitives/Button')).toBe(false)
    expect(fixtureMatches(fixtures[2], '*:tones')).toBe(true)
  })

  it('combines --filter with selectors', () => {
    expect(selectFixtures(fixtures, { filter: 'Button', selectors: [] }).map((fixture) => fixture.id))
      .toEqual(['primitives/Button:variants', 'primitives/Button:disabled'])
    expect(selectFixtures(fixtures, { filter: null, selectors: ['Notice:*'] }).map((fixture) => fixture.id))
      .toEqual(['Notice:tones'])
  })

  it('names screenshots injectively from ids without path separators', () => {
    const first = outputFileName('primitives/Button:variants', 'dark')
    const second = outputFileName('primitives__Button:variants', 'dark')
    expect(first).toBe('primitives%2FButton%3Avariants-dark.png')
    expect(first).not.toBe(second)
    expect(themesFor('both')).toEqual(['dark', 'light'])
    expect(themesFor('light')).toEqual(['light'])
  })
})

describe('fixture CLI arguments', () => {
  it('parses selectors and options', () => {
    expect(parseFixtureArgs(['Button:*', '--theme', 'both', '--out', '/tmp/out', '--filter', 'Button', '--keep']))
      .toEqual({
        list: false,
        help: false,
        theme: 'both',
        out: '/tmp/out',
        filter: 'Button',
        keep: true,
        selectors: ['Button:*']
      })
  })

  it('rejects invalid themes and unknown options', () => {
    expect(() => parseFixtureArgs(['--theme', 'sepia'])).toThrow('dark, light, or both')
    expect(() => parseFixtureArgs(['--nope'])).toThrow('Unknown option')
    expect(() => parseFixtureArgs(['--out'])).toThrow('--out expects a directory')
    expect(() => parseFixtureArgs(['--out', '--theme', 'light'])).toThrow('--out expects a directory')
    expect(() => parseFixtureArgs(['--filter', '--theme', 'light'])).toThrow('--filter expects text')
  })
})

describe('fixture entry', () => {
  it('imports production styles, the runtime, and selected fixture modules', () => {
    const source = fixtureEntrySource([
      {
        id: 'primitives/Button:variants',
        exportName: 'variants',
        importPath: '/src/renderer/components/primitives/Button.fixture.tsx'
      }
    ])
    expect(source).toContain("import '/src/renderer/styles.css'")
    expect(source).toContain("import { startFixtureRuntime } from '/src/renderer/fixture-runtime.tsx'")
    expect(source).toContain("from \"/src/renderer/components/primitives/Button.fixture.tsx\"")
    expect(source).toContain('"primitives/Button:variants": { module: fixture0, exportName: "variants" }')
  })
})
