import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { analyze, designDirectoriesFromArgs, markdownTargets, orphanDesignFiles, resolveReference } from './docs-link-graph.mjs'

let root: string

function write(path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  writeFileSync(join(root, path), content)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'scry-docs-link-graph-'))
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('docs link graph', () => {
  it('reads inline links and html anchors without duplicating them', () => {
    expect(markdownTargets('[a](x.md) [a again](x.md) <a href="y.md">y</a> ![i](z.png)')).toEqual(['x.md', 'y.md', 'z.png'])
  })

  it('resolves a relative link against the linking file, not the repository root', () => {
    write('docs/plan/README.md', '')
    write('docs/nested/note.md', '[plan](../plan/README.md)')
    expect(resolveReference(root, 'docs/nested/note.md', '../plan/README.md')).toEqual({ kind: 'file', path: 'docs/plan/README.md' })
  })

  it('treats a directory link as its README and reports a directory without one', () => {
    write('docs/README.md', '')
    write('docs/with/README.md', '')
    mkdirSync(join(root, 'docs/without'), { recursive: true })
    expect(resolveReference(root, 'docs/README.md', 'with')).toEqual({ kind: 'file', path: 'docs/with/README.md' })
    expect(resolveReference(root, 'docs/README.md', 'without')).toEqual({ kind: 'missing', path: 'docs/without' })
  })

  it('resolves a symlinked rule file against its canonical target directory', () => {
    write('.agents/AGENTS.md', '')
    write('docs/agent/verification.md', '')
    symlinkSync(join(root, '.agents/AGENTS.md'), join(root, 'AGENTS.md'))
    write('docs/agent/README.md', '[verification](../docs/agent/verification.md)')
    write('.agents/AGENTS.md', '[verification](../docs/agent/verification.md)')
    expect(resolveReference(root, 'AGENTS.md', '../docs/agent/verification.md')).toEqual({ kind: 'file', path: 'docs/agent/verification.md' })
    expect(resolveReference(root, 'AGENTS.md', 'AGENTS.md')).toEqual({ kind: 'file', path: '.agents/AGENTS.md' })
  })

  it('ignores external links and bare anchors', () => {
    expect(resolveReference(root, 'a.md', 'https://example.invalid/x')).toEqual({ kind: 'external' })
    expect(resolveReference(root, 'a.md', '#section')).toEqual({ kind: 'anchor' })
  })

  it('follows links from the entry point and every kept seed, and reports the rest', () => {
    write('.agents/AGENTS.md', '[arch](../docs/agent/architecture.md)\n')
    write('docs/agent/architecture.md', '[detail](detail.md)\n')
    write('docs/agent/detail.md', 'no links\n')
    write('docs/agent/unlinked.md', 'nobody links here\n')
    write('README.md', '[glossary](GLOSSARY.md)\n')
    write('GLOSSARY.md', '[orphan by link, kept by seed](docs/agent/seed.md)\n')
    write('docs/agent/seed.md', 'no links\n')
    write('.agents/skills/demo/SKILL.md', 'kept by prefix\n')
    const tracked = [
      '.agents/AGENTS.md', 'docs/agent/architecture.md', 'docs/agent/detail.md', 'docs/agent/unlinked.md',
      'README.md', 'GLOSSARY.md', 'docs/agent/seed.md', '.agents/skills/demo/SKILL.md'
    ]
    const result = analyze(root, tracked)
    expect([...result.reachable].sort()).toEqual([
      '.agents/AGENTS.md', '.agents/skills/demo/SKILL.md', 'GLOSSARY.md', 'README.md',
      'docs/agent/architecture.md', 'docs/agent/detail.md', 'docs/agent/seed.md'
    ])
    expect(result.unreachable).toEqual(['docs/agent/unlinked.md'])
  })

  it('reports missing targets and ignores links that only differ by anchor', () => {
    write('.agents/AGENTS.md', '[gone](gone.md) [fine](../docs/agent/architecture.md#x)\n')
    write('docs/agent/architecture.md', 'ok\n')
    const result = analyze(root, ['.agents/AGENTS.md', 'docs/agent/architecture.md'])
    expect(result.brokenLinks.map((link) => link.path)).toEqual(['.agents/gone.md'])
  })

  it('keeps a doc that a tracked non-markdown file names', () => {
    write('.agents/AGENTS.md', 'no links\n')
    write('docs/agent/runbook.md', 'names the script\n')
    write('scripts/check.mjs', "readFileSync('docs/agent/runbook.md')\n")
    const result = analyze(root, ['.agents/AGENTS.md', 'docs/agent/runbook.md', 'scripts/check.mjs'])
    expect(result.unreachable).toEqual([])
    expect(result.referencedElsewhere.get('docs/agent/runbook.md')).toEqual(['scripts/check.mjs'])
  })

  it('treats every non-flag argument as a design directory', () => {
    expect(designDirectoriesFromArgs(['--json', 'docs/handoff', 'docs/design'])).toEqual(['docs/handoff', 'docs/design'])
    expect(designDirectoriesFromArgs(['docs/design', '--json'])).toEqual(['docs/design'])
    expect(designDirectoriesFromArgs([])).toEqual([])
  })

  it('reports design files that neither the link graph nor a tracked file names', () => {
    write('.agents/AGENTS.md', '[shot](../docs/mockups/used.png)\n')
    write('docs/mockups/used.png', 'png')
    write('docs/mockups/unused.png', 'png')
    write('docs/design/decisions.md', 'no design files here\n')
    const tracked = ['.agents/AGENTS.md', 'docs/mockups/used.png', 'docs/mockups/unused.png', 'docs/design/decisions.md']
    const result = analyze(root, tracked)
    expect(orphanDesignFiles(root, tracked, result, ['docs/mockups'])).toEqual(['docs/mockups/unused.png'])
    expect(orphanDesignFiles(root, tracked, result, ['docs/design'])).toEqual([])
  })
})