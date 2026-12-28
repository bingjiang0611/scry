import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { childCommand, parseCommand } from './dev-cli/cli-args.mjs'
import { commands } from './dev-cli/commands.mjs'

const root = process.cwd()

function collectAnchors(markdown: string): Set<string> {
  const anchors = new Set<string>()
  for (const match of markdown.matchAll(/id=["']([^"']+)["']/g)) {
    anchors.add(match[1])
  }
  let inFence = false
  for (const line of markdown.split(/\r?\n/)) {
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const heading = line.match(/^#{1,6}\s+(.*)$/)
    if (!heading) continue
    const rawHeading = heading[1].trim()
    anchors.add(rawHeading)
    const slug = rawHeading
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/ /g, '-')
    anchors.add(slug)
  }
  return anchors
}

function collectRelativeLinks(markdown: string): Array<{ line: number; target: string }> {
  const links: Array<{ line: number; target: string }> = []
  let inFence = false
  const lines = markdown.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.trimStart().startsWith('```')) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const cleaned = line.replace(/`[^`]*`/g, '')
    for (const match of cleaned.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = match[1].trim()
      if (/^(?:https?:|mailto:)/.test(target)) continue
      links.push({ line: i + 1, target })
    }
  }
  return links
}

function trackedSkillNames(): string[] {
  const output = execFileSync('git', ['ls-files', '-z', '.agents/skills/*/SKILL.md'], {
    cwd: root,
    encoding: 'utf8'
  })
  return output
    .split('\0')
    .filter(file => /^\.agents\/skills\/[^/]+\/SKILL\.md$/.test(file))
    .map(file => file.split('/')[2])
    .sort()
}

describe('canonical agent instructions', () => {
  it('uses a root discovery symlink to the only project rule body', () => {
    const entry = resolve(root, 'AGENTS.md')
    const canonical = resolve(root, '.agents/AGENTS.md')
    expect(lstatSync(entry).isSymbolicLink()).toBe(true)
    expect(realpathSync(entry)).toBe(canonical)
    expect(lstatSync(canonical).isFile()).toBe(true)
    expect(readFileSync(entry, 'utf8')).toBe(readFileSync(canonical, 'utf8'))
    expect(existsSync(resolve(root, 'CLAUDE.md'))).toBe(false)
  })

  it('keeps every tracked skill only in the shared skills directory', () => {
    const skills = trackedSkillNames()
    expect(skills.length).toBeGreaterThanOrEqual(10)
    for (const name of skills) {
      expect(lstatSync(resolve(root, '.agents/skills', name, 'SKILL.md')).isFile(), name).toBe(true)
      expect(existsSync(resolve(root, '.claude/skills', name)), name).toBe(false)
    }
  })

  it('keeps the repository launcher and npm dev CLI entrypoints wired', () => {
    const launcher = resolve(root, 'bin/scry-dev')
    expect(lstatSync(launcher).isFile()).toBe(true)
    expect(() => accessSync(launcher, constants.X_OK)).not.toThrow()
    expect(readFileSync(launcher, 'utf8')).toContain('scripts/dev-cli/index.mjs')
    expect(lstatSync(resolve(root, 'scripts/dev-cli/index.mjs')).isFile()).toBe(true)
    const { scripts } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
    expect(scripts.devctl).toBe('node scripts/dev-cli/index.mjs')
    expect(scripts['typecheck:dev-cli']).toMatch(/\S/)
  })

  const cliDocs = ['.agents/AGENTS.md', '.agents/skills/verify-scry/SKILL.md', 'docs/agent/acceptance-and-handoff.md']
  it('keeps documented dev CLI paths and flags in the command tree', () => {
    for (const doc of cliDocs) {
      const markdown = readFileSync(resolve(root, doc), 'utf8')
      for (const [, invocation] of markdown.matchAll(/`(?:\.\/bin\/scry-dev|npm run --silent devctl --) ([^`]+)`/g)) {
        const argv = invocation.split(/\s+/)
        const top = childCommand(commands, argv[0])
        expect(top, `${doc}: ${invocation}`).toBeDefined()
        if (top?.children && argv.length === 1) continue
        // These snippets document commands, not executable invocations with instance IDs.
        expect(() => parseCommand(commands, [...argv, '--help'], root), `${doc}: ${invocation}`).not.toThrow()
      }
    }
  })

  it('keeps relative links and anchors valid across agent instructions, skills and core guides', () => {
    const guides = readdirSync(resolve(root, 'docs/agent'))
      .filter(name => name.endsWith('.md') && !name.startsWith('source-comment-audit'))
      .sort()
      .map(name => resolve(root, 'docs/agent', name))
    const skills = trackedSkillNames().map(name => resolve(root, '.agents/skills', name, 'SKILL.md'))
    const files = [resolve(root, '.agents/AGENTS.md'), ...skills, ...guides]
    const cache = new Map<string, Set<string>>()
    const anchorsFor = (file: string) => {
      let anchors = cache.get(file)
      if (!anchors) {
        anchors = collectAnchors(readFileSync(file, 'utf8'))
        cache.set(file, anchors)
      }
      return anchors
    }

    const broken: string[] = []
    for (const file of files) {
      const content = readFileSync(file, 'utf8')
      for (const [index, line] of content.split(/\r?\n/).entries()) {
        if (/(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/]+|\/home\/[^/]+)\/\.agents\/skills\/[^/]+\/SKILL\.md/.test(line)) {
          broken.push(`${file}:${index + 1} -> link to a tracked skill or document the external prerequisite without a local path`)
        }
      }
      for (const { line, target } of collectRelativeLinks(content)) {
        const [rawPath, anchor] = target.split('#')
        const resolved = rawPath ? resolve(dirname(file), rawPath) : file
        if (!existsSync(resolved)) {
          broken.push(`${file}:${line} -> missing target ${target}`)
          continue
        }
        if (anchor && lstatSync(resolved).isFile() && !anchorsFor(resolved).has(anchor)) {
          broken.push(`${file}:${line} -> missing anchor #${anchor} in ${resolved}`)
        }
      }
    }
    expect(broken).toEqual([])
  })

  it('keeps .review/checklist.json incident_ref targets aligned with doc headings', () => {
    const checklist = JSON.parse(readFileSync(resolve(root, '.review/checklist.json'), 'utf8')) as {
      items: Array<{ id: string; incident_ref?: string }>
    }
    const broken: string[] = []
    for (const item of checklist.items) {
      if (!item.incident_ref) continue
      const [rawPath, anchor] = item.incident_ref.split('#')
      const resolved = resolve(root, rawPath)
      if (!existsSync(resolved)) {
        broken.push(`${item.id}: missing ${rawPath}`)
        continue
      }
      if (anchor && !collectAnchors(readFileSync(resolved, 'utf8')).has(anchor)) {
        broken.push(`${item.id}: missing anchor #${anchor} in ${rawPath}`)
      }
    }
    expect(broken).toEqual([])
  })
})
