import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { DependencySkip, missing, record } from './dependency-files'

interface Maps {
  files: string[]
  prefixes: Map<string, string[]>
}

const empty = (): Maps => ({ files: [], prefixes: new Map() })

function pathName(value: unknown): string {
  if (typeof value !== 'string' || value.length > 1024 || /['\\\x00-\x1f]/.test(value))
    throw new DependencySkip('unsupported')
  const path = value.replace(/^(?:\.\/)+/, '').replace(/\/$/, '')
  if (path.split('/').some(part => !part || part === '.' || part === '..')) throw new DependencySkip('unsupported')
  return path
}

function prefixEntry(maps: Maps, name: string, path: string) {
  if (!name || !name.endsWith('\\')) throw new DependencySkip('unsupported')
  const values = maps.prefixes.get(name) ?? []
  values.push(path)
  maps.prefixes.set(name, values)
}

function declaredMaps(project: Record<string, unknown>): Maps {
  const expected = empty()
  for (const key of ['autoload', 'autoload-dev']) {
    const declarations = record(project[key] ?? {})
    if (Object.keys(declarations).some(name => name !== 'psr-4' && name !== 'files')) throw new DependencySkip('unsupported')
    const files = declarations.files ?? []
    if (!Array.isArray(files)) throw new DependencySkip('mismatch')
    for (const path of files) expected.files.push(pathName(path))
    for (const [prefix, value] of Object.entries(record(declarations['psr-4'] ?? {}))) {
      for (const path of Array.isArray(value) ? value : [value]) prefixEntry(expected, prefix, pathName(path))
    }
  }
  if (expected.files.length > 1024) throw new DependencySkip('unsupported')
  return expected
}

// Read only Composer 2's literal root-relative entries. Never include a PHP
// file or interpret it as code. Vendor package mappings have a different base.
function readMappings(maps: Maps, contents: string, table?: 'files' | 'prefixDirsPsr4' | 'other') {
  const root = table ? '$baseDir' : "__DIR__ . '/../..'"
  let section: string | undefined = table
  let prefix = ''
  for (const raw of contents.split('\n')) {
    const line = raw.trim()
    if (!table && line.startsWith('public static $')) {
      section = /^public static \$(\w+) /.exec(line)?.[1]
      prefix = ''
    }
    if (line.startsWith("'")) prefix = /^'([^']+)' *=>/.exec(line)?.[1].replaceAll('\\\\', '\\') ?? ''
    if (!line.includes(root) || line === '$baseDir = dirname($vendorDir);') continue
    for (const expression of line.split(root).slice(1)) {
      const path = /^ \. '\/([^']+)'/.exec(expression)?.[1]
      if (!path) throw new DependencySkip('unsupported')
      if (section === 'files') maps.files.push(pathName(path))
      else if (section === 'prefixDirsPsr4') prefixEntry(maps, prefix, pathName(path))
      else throw new DependencySkip('unsupported')
    }
  }
}

function matches(expected: Maps, actual: Maps): boolean {
  if (expected.prefixes.size !== actual.prefixes.size || JSON.stringify(expected.files) !== JSON.stringify(actual.files)) return false
  for (const [prefix, directories] of expected.prefixes) {
    if (JSON.stringify(directories) !== JSON.stringify(actual.prefixes.get(prefix))) return false
  }
  return true
}

export async function verifyComposerMaps(root: string, project: Record<string, unknown>, files: Map<string, string>) {
  const expected = declaredMaps(project)
  const standard = empty()
  readMappings(standard, files.get('autoload_files.php') ?? '', 'files')
  readMappings(standard, files.get('autoload_psr4.php') ?? '', 'prefixDirsPsr4')
  readMappings(standard, files.get('autoload_namespaces.php') ?? '', 'other')
  readMappings(standard, files.get('autoload_classmap.php') ?? '', 'other')
  const optimized = empty()
  readMappings(optimized, files.get('autoload_static.php') ?? '')
  if (!matches(expected, standard) || !matches(expected, optimized)) throw new DependencySkip('mismatch')
  for (const path of expected.files) {
    const file = join(root, path)
    const info = await lstat(file).catch(error => { if (!missing(error)) throw error })
    if (!info?.isFile() || await realpath(file) !== file) throw new DependencySkip('mismatch')
  }
}
