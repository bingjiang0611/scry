import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = process.cwd()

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

  it('keeps post-PR review follow-up wired to the wait script', () => {
    const agents = readFileSync(resolve(root, '.agents/AGENTS.md'), 'utf8')
    const workflow = readFileSync(resolve(root, 'docs/agent/pr-workflow.md'), 'utf8')
    const skill = readFileSync(resolve(root, '.agents/skills/review-kit-quick/SKILL.md'), 'utf8')
    expect(existsSync(resolve(root, 'scripts/wait-pr-review.sh'))).toBe(true)
    expect(existsSync(resolve(root, 'scripts/wait-pr-review.py'))).toBe(true)
    expect(agents).toContain('scripts/wait-pr-review.sh')
    expect(agents).toContain('pr-workflow.md#pr-review-followup')
    expect(workflow).toContain('scripts/wait-pr-review.sh')
    expect(workflow).toContain('--verify')
    expect(skill).toContain('scripts/wait-pr-review.sh')
  })

  it.each(['chrome-devtools-cli', 'contribution-triage', 'modern-web-guidance', 'scry-design-system', 'scry-performance-climb', 'software-craft-glossary', 'verify-scry'])(
    'keeps %s only in the shared skills directory',
    (name) => {
      expect(lstatSync(resolve(root, '.agents/skills', name, 'SKILL.md')).isFile()).toBe(true)
      expect(existsSync(resolve(root, '.claude/skills', name))).toBe(false)
    },
  )
})
