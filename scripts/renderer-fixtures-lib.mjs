import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import ts from 'typescript'

export const FIXTURE_SUFFIX = '.fixture.tsx'
export const FIXTURE_ROOTS = ['src/renderer/components']

export const DEFAULT_FIXTURE_OPTIONS = {
  list: false,
  help: false,
  theme: 'dark',
  out: '.cache/fixtures',
  filter: null,
  keep: false,
  selectors: []
}

export function parseFixtureArgs(argv) {
  const options = { ...DEFAULT_FIXTURE_OPTIONS, selectors: [] }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--list') options.list = true
    else if (arg === '--help' || arg === '-h') options.help = true
    else if (arg === '--keep') options.keep = true
    else if (arg === '--theme') {
      const value = argv[++index]
      if (value !== 'dark' && value !== 'light' && value !== 'both') {
        throw new Error('--theme expects dark, light, or both')
      }
      options.theme = value
    } else if (arg === '--out') {
      const value = argv[++index]
      if (!value || value.startsWith('--')) throw new Error('--out expects a directory')
      options.out = value
    } else if (arg === '--filter') {
      const value = argv[++index]
      if (!value || value.startsWith('--')) throw new Error('--filter expects text')
      options.filter = value
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`)
    } else {
      options.selectors.push(arg)
    }
  }
  return options
}

function walk(directory, files) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) walk(path, files)
    else if (entry.isFile() && entry.name.endsWith(FIXTURE_SUFFIX)) files.push(path)
  }
  return files
}

function unwrapExpression(expression) {
  let current = expression
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

export function discoverFixtures(repoRoot) {
  const fixtures = []
  const seen = new Set()
  for (const fixtureRoot of FIXTURE_ROOTS) {
    const directory = join(repoRoot, fixtureRoot)
    let files
    try {
      files = walk(directory, [])
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue
      throw error
    }
    for (const file of files) {
      const relativePath = relative(directory, file).split(sep).join('/')
      const base = relativePath.slice(0, -FIXTURE_SUFFIX.length)
      const source = readFileSync(file, 'utf8')
      const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
      const exports = []
      for (const statement of sourceFile.statements) {
        if (!ts.isVariableStatement(statement) || !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue
          const initializer = unwrapExpression(declaration.initializer)
          if (!ts.isCallExpression(initializer)) continue
          if (ts.isIdentifier(initializer.expression) && initializer.expression.text === 'defineFixture') exports.push(declaration.name.text)
        }
      }
      if (exports.length === 0) throw new Error(`${relativePath} exports no defineFixture(...) const`)
      for (const exportName of exports) {
        const id = `${base}:${exportName}`
        if (seen.has(id)) throw new Error(`Duplicate fixture id: ${id}`)
        seen.add(id)
        fixtures.push({
          id,
          exportName,
          base,
          file,
          importPath: `/${fixtureRoot}/${base}${FIXTURE_SUFFIX}`
        })
      }
    }
  }
  return fixtures.sort((left, right) => left.id.localeCompare(right.id))
}

export function fixtureMatches(fixture, selector) {
  if (selector === fixture.id) return true
  if (!selector.includes('*')) return false
  const pattern = selector
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${pattern}$`).test(fixture.id)
}

export function selectFixtures(fixtures, options) {
  return fixtures.filter((fixture) => {
    if (options.filter && !fixture.id.includes(options.filter)) return false
    if (options.selectors.length === 0) return true
    return options.selectors.some((selector) => fixtureMatches(fixture, selector))
  })
}

export function outputFileName(fixtureId, theme) {
  return `${encodeURIComponent(fixtureId)}-${theme}.png`
}

export function fixtureEntrySource(fixtures) {
  const imports = fixtures.map(
    (fixture, index) => `import * as fixture${index} from ${JSON.stringify(fixture.importPath)}`
  )
  const registry = fixtures.map((fixture, index) =>
    `${JSON.stringify(fixture.id)}: { module: fixture${index}, exportName: ${JSON.stringify(fixture.exportName)} }`
  )
  // Keep these stylesheet imports in sync with src/renderer/main.tsx; component
  // stylesheets imported by fixtures must load before the global stylesheets.
  return [
    `import { startFixtureRuntime } from '/src/renderer/fixture-runtime.tsx'`,
    ...imports,
    `import '/src/renderer/styles.css'`,
    `import '/src/renderer/motion.css'`,
    `import '/src/renderer/analytics-page.css'`,
    `import '/src/renderer/inventory-evidence.css'`,
    `import '/src/renderer/session-evidence.css'`,
    `import '/src/renderer/codex-alignment.css'`,
    `import '/src/renderer/styles-streaming.css'`,
    `startFixtureRuntime({ ${registry.join(', ')} })`
  ].join('\n')
}

export function themesFor(theme) {
  return theme === 'both' ? ['dark', 'light'] : [theme]
}
