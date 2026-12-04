#!/usr/bin/env node
// Documentation reachability and link checks. Two questions:
//   1. Which tracked docs can an agent actually reach from the rule entry point?
//   2. Which relative links point at files that no longer exist?
// Relative links resolve against the realpath directory of the linking file, so a symlinked
// rule file (root AGENTS.md) behaves like its canonical target.
import { execFileSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ENTRY = '.agents/AGENTS.md'

/** Documentation that must survive even when the link graph never reaches it. */
export const KEPT_PREFIXES = [
  '.github/',
  '.macroscope/',
  '.agents/skills/',
  'third-party/'
]

/** Root files kept regardless of reachability. */
export const KEPT_ROOT_FILES = [
  'README.md',
  'PRODUCT.md',
  'DESIGN.md',
  'GLOSSARY.md',
  'CONTRIBUTING.md',
  'THIRD_PARTY_NOTICES.md'
]

const LINK_RE = /\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)|<a\s[^>]*href="([^"]+)"/g
const DESIGN_EXTS = ['.png', '.jpg', '.jpeg', '.svg', '.html', '.pen', '.fig', '.gif', '.webp', '.pdf']

export function isDesignFile(path) {
  return DESIGN_EXTS.some((ext) => path.toLowerCase().endsWith(ext))
}

/** Raw link targets in one markdown document, in source order, without duplicates. */
export function markdownTargets(source) {
  const targets = []
  for (const match of source.matchAll(LINK_RE)) {
    const target = match[1] ?? match[2]
    if (target && !targets.includes(target)) targets.push(target)
  }
  return targets
}

/** `docs/plans` (a directory link) counts as `docs/plans/README.md`. */
export function directoryReadme(path) {
  return join(path, 'README.md')
}

export function resolveReference(root, fromFile, target) {
  const bare = target.split('#')[0].split('?')[0]
  if (!bare) return { kind: 'anchor' }
  if (/^[a-z][a-z0-9+.-]*:/i.test(bare) || bare.startsWith('//')) return { kind: 'external' }
  const decoded = decodeURIComponent(bare)
  const canonicalRoot = realpathSync(root)
  const base = dirname(realpathSync(join(root, fromFile)))
  const absolute = resolve(base, decoded)
  if (!existsSync(absolute)) return { kind: 'missing', path: relative(canonicalRoot, absolute) }
  const stat = statSync(absolute)
  if (stat.isDirectory()) {
    const readme = directoryReadme(absolute)
    if (!existsSync(readme)) return { kind: 'missing', path: relative(canonicalRoot, absolute) }
    return { kind: 'file', path: relative(canonicalRoot, readme) }
  }
  return { kind: 'file', path: relative(canonicalRoot, absolute) }
}

/** Repository-relative paths of tracked text files, excluding markdown. */
function trackedTextFiles(root, tracked) {
  const files = []
  for (const file of tracked) {
    if (file.endsWith('.md') || file.endsWith('.mdx')) continue
    const absolute = join(root, file)
    let content
    try {
      if (!lstatSync(absolute).isFile()) continue
      content = readFileSync(absolute)
    } catch {
      continue
    }
    if (content.includes(0)) continue
    files.push({ path: file, content: content.toString('utf8') })
  }
  return files
}

/**
 * Map each tracked path to the non-markdown files that name it as a token. A bare basename only
 * counts when it identifies exactly one tracked path; `README.md` and other repeated names would
 * otherwise match every script that mentions them, so those need the repository-relative path.
 */
export function nonMarkdownReferences(tracked, nonMarkdown) {
  const basenames = new Map()
  for (const path of tracked) {
    const base = path.slice(path.lastIndexOf('/') + 1)
    basenames.set(base, (basenames.get(base) ?? 0) + 1)
  }
  const names = new Map()
  for (const path of tracked) {
    const base = path.slice(path.lastIndexOf('/') + 1)
    const keys = basenames.get(base) === 1 ? [path, base] : [path]
    for (const name of keys) {
      if (!names.has(name)) names.set(name, [])
      names.get(name).push(path)
    }
  }
  const references = new Map()
  for (const file of nonMarkdown) {
    for (const token of file.content.match(/[\w.@+~/-]+/g) ?? []) {
      for (const path of names.get(token) ?? []) {
        if (!references.has(path)) references.set(path, [])
        const hits = references.get(path)
        if (!hits.includes(file.path)) hits.push(file.path)
      }
    }
  }
  return references
}

function keptByRule(path) {
  if (KEPT_ROOT_FILES.includes(path)) return true
  if (KEPT_PREFIXES.some((prefix) => path.startsWith(prefix))) return true
  if (/^apps\/[^/]+\/README/.test(path)) return true
  return false
}

/**
 * Follow relative links from the rule entry point plus every kept seed until nothing new
 * appears, and report what stays unreachable.
 */
export function analyze(root, tracked) {
  const markdown = tracked.filter((file) => file.endsWith('.md'))
  const texts = new Map()
  const read = (file) => {
    if (!texts.has(file)) {
      try {
        texts.set(file, readFileSync(join(root, file), 'utf8'))
      } catch {
        texts.set(file, '')
      }
    }
    return texts.get(file)
  }
  const edges = new Map()
  const links = new Map()
  for (const file of markdown) {
    const resolved = markdownTargets(read(file))
      .map((target) => resolveReference(root, file, target))
      .filter((result) => result.kind !== 'external' && result.kind !== 'anchor')
    edges.set(file, resolved.filter((result) => result.kind === 'file').map((result) => result.path))
    links.set(file, resolved)
  }
  const trackedSet = new Set(tracked)
  const reachable = new Set()
  const queue = [ENTRY]
  for (const file of markdown) if (keptByRule(file)) queue.push(file)
  while (queue.length) {
    const file = queue.shift()
    if (reachable.has(file)) continue
    reachable.add(file)
    for (const next of edges.get(file) ?? []) {
      if (trackedSet.has(next) && !reachable.has(next)) queue.push(next)
    }
  }
  const nonMarkdown = trackedTextFiles(root, tracked)
  const referencedElsewhere = nonMarkdownReferences(tracked, nonMarkdown)
  const unreachable = markdown.filter((file) => !reachable.has(file) && !referencedElsewhere.has(file))
  const brokenLinks = []
  for (const file of markdown) {
    for (const link of links.get(file) ?? []) {
      if (link.kind === 'missing') brokenLinks.push({ file, path: link.path })
    }
  }
  return { reachable, unreachable, referencedElsewhere, brokenLinks, links }
}

/** Design files that neither the link graph nor any tracked file names. */
export function orphanDesignFiles(root, tracked, analysis, directories) {
  const named = new Set(analysis.referencedElsewhere.keys())
  for (const file of analysis.reachable) {
    for (const link of analysis.links.get(file) ?? []) if (link.kind === 'file') named.add(link.path)
  }
  return tracked.filter((path) => isDesignFile(path) &&
    directories.some((directory) => path.startsWith(`${directory.replace(/\/$/, '')}/`)) &&
    !named.has(path))
}

function gitTracked(root) {
  return execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0')
    .filter(Boolean)
}

export function formatReport(root, analysis, orphans) {
  const lines = []
  lines.push(`reachable docs: ${analysis.reachable.size}`)
  lines.push(`unreachable docs: ${analysis.unreachable.length}`)
  const byDirectory = new Map()
  for (const file of analysis.unreachable) {
    const directory = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '.'
    byDirectory.set(directory, (byDirectory.get(directory) ?? 0) + 1)
  }
  for (const [directory, count] of [...byDirectory].sort((a, b) => b[1] - a[1])) {
    lines.push(`  ${String(count).padStart(4)}  ${directory}`)
  }
  lines.push(`broken relative links: ${analysis.brokenLinks.length}`)
  for (const { file, path } of analysis.brokenLinks) lines.push(`  ${file} -> ${path}`)
  lines.push(`orphan design files: ${orphans.length}`)
  for (const file of orphans) lines.push(`  ${file}`)
  return lines.join('\n') + '\n'
}

/** Design directories from CLI arguments; flags such as --json are never directories. */
export function designDirectoriesFromArgs(argv) {
  return argv.filter((argument) => !argument.startsWith('--'))
}

function main(argv) {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const tracked = gitTracked(root)
  const analysis = analyze(root, tracked)
  const designDirectories = designDirectoriesFromArgs(argv)
  const orphans = designDirectories.length ? orphanDesignFiles(root, tracked, analysis, designDirectories) : []
  if (argv.includes('--json')) {
    process.stdout.write(JSON.stringify({
      reachable: [...analysis.reachable].sort(),
      unreachable: analysis.unreachable,
      referencedElsewhere: Object.fromEntries(analysis.referencedElsewhere),
      brokenLinks: analysis.brokenLinks,
      orphans
    }, null, 2) + '\n')
    return 0
  }
  process.stdout.write(formatReport(root, analysis, orphans))
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2))
}
