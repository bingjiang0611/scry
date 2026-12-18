import { describe, expect, it } from 'vitest'
import { slashCommandInsertion } from './composer-utils'

describe('slashCommandInsertion', () => {
  it('starts an empty draft with a slash command', () => {
    expect(slashCommandInsertion('')).toBe('/')
    expect(slashCommandInsertion('   ')).toBe('/')
  })

  it('keeps an existing command token so the slash menu can reopen', () => {
    expect(slashCommandInsertion('/')).toBe('/')
    expect(slashCommandInsertion('/hel')).toBe('/hel')
  })

  it('does not rewrite a plain draft', () => {
    expect(slashCommandInsertion('fix bug')).toBeNull()
    expect(slashCommandInsertion('修复这个页面')).toBeNull()
    expect(slashCommandInsertion('/help fix')).toBeNull()
  })
})
