import { describe, expect, it } from 'vitest'
import { replacePathPrefix } from './WorkspacePanel'

describe('replacePathPrefix', () => {
  it.each([
    ['notes/file.md', 'notes', '$&/file.md', '$&'],
    ['notes/file.md', 'notes', 'archive/$$/file.md', 'archive/$$'],
    ['notes', 'notes', '$id', '$id'],
    ['notes/file.md', 'notes', '$`/file.md', '$`'],
    ['notes/file.md', 'notes', "$'/file.md", "$'"]
  ])('replaces %s literally at a path boundary', (selected, from, expected, to) => {
    expect(replacePathPrefix(selected, from, to)).toBe(expected)
  })

  it('leaves sibling prefixes and interior directory names alone', () => {
    expect(replacePathPrefix('notes-old/file.md', 'notes', 'renamed')).toBe('notes-old/file.md')
    expect(replacePathPrefix('archive/notes/file.md', 'notes', 'renamed')).toBe('archive/notes/file.md')
  })
})
