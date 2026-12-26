import { describe, expect, it } from 'vitest'
import { defaultPermissionMode, permissionEffect, permissionEffectWithinCaller, permissionWithinCaller, supportedPermissionModes } from './permission-policy'
import { PROVIDER_IDS } from './provider'

describe('permission-policy effective comparison', () => {
  it('offers only supported permission choices and never invents one for an unknown provider', () => {
    for (const id of PROVIDER_IDS) {
      const modes = supportedPermissionModes(id)
      expect(modes).toContain(defaultPermissionMode(id))
      for (const mode of modes) expect(permissionEffectWithinCaller(id, mode, id, mode)).toBe(true)
    }
    expect(supportedPermissionModes('pi')).toEqual(['full_access'])
    expect(supportedPermissionModes('rotom')).toEqual(['full_access'])
    expect(supportedPermissionModes('codex')).toEqual(['default', 'auto_review', 'full_access'])
    expect(supportedPermissionModes('toString')).toEqual([])
  })

  it('does not map same-named modes across Providers by rank', () => {
    expect(permissionEffectWithinCaller('claude', 'default', 'codex', 'default')).toBe(false)
    expect(permissionEffectWithinCaller('codex', 'default', 'claude', 'default')).toBe(false)
    expect(permissionEffectWithinCaller('claude', 'auto_accept_edits', 'codex', 'default')).toBe(true)
    expect(permissionEffectWithinCaller('claude', 'auto_review', 'codex', 'auto_review')).toBe(false)
    expect(permissionEffectWithinCaller('claude', 'auto_review', 'qoder', 'auto_review')).toBe(false)
    expect(permissionEffectWithinCaller('claude', 'auto_review', 'claude', 'auto_review')).toBe(true)
  })

  it('allows compatible cross-Provider modes without letting a non-full caller reach full_access', () => {
    expect(permissionEffectWithinCaller('claude', 'default', 'qoder', 'default')).toBe(true)
    expect(permissionEffectWithinCaller('claude', 'default', 'opencode', 'default')).toBe(true)
    expect(permissionEffectWithinCaller('claude', 'default', 'antigravity', 'default')).toBe(true)
    expect(permissionEffectWithinCaller('claude', 'auto_accept_edits', 'antigravity', 'auto_accept_edits')).toBe(true)
    expect(permissionEffectWithinCaller('codex', 'full_access', 'rotom', 'full_access')).toBe(true)
    expect(permissionEffectWithinCaller('pi', 'full_access', 'codex', 'full_access')).toBe(true)
    expect(permissionEffectWithinCaller('claude', 'default', 'rotom', 'full_access')).toBe(false)
    expect(permissionEffectWithinCaller('codex', 'auto_review', 'claude', 'full_access')).toBe(false)
  })

  it('resolves a missing target mode only to a mode the Provider can actually execute', () => {
    expect(defaultPermissionMode('claude')).toBe('default')
    expect(defaultPermissionMode('codex')).toBe('default')
    expect(defaultPermissionMode('opencode')).toBe('default')
    expect(defaultPermissionMode('pi')).toBe('full_access')
    expect(defaultPermissionMode('rotom')).toBe('full_access')
    expect(defaultPermissionMode('unknown')).toBeNull()
    expect(defaultPermissionMode('toString')).toBeNull()
    expect(defaultPermissionMode(null)).toBeNull()
  })

  it('fails closed when a Provider or mode has no verified effect entry', () => {
    expect(permissionEffect('unknown', 'default')).toBeUndefined()
    expect(permissionEffect('pi', 'default')).toBeUndefined()
    expect(permissionEffectWithinCaller('pi', 'auto_review', 'opencode', 'default')).toBe(false)
    expect(permissionEffectWithinCaller('claude', 'default', 'codex', 'auto_accept_edits')).toBe(false)
  })

  it('selects the highest effect-compatible target mode, not merely a lower rank', () => {
    const codex = ['default', 'auto_review', 'full_access'] as const
    expect(permissionWithinCaller('default', codex, { callerProvider: 'claude', targetProvider: 'codex' }))
      .toMatchObject({ ok: false })
    expect(permissionWithinCaller('auto_accept_edits', codex, { callerProvider: 'claude', targetProvider: 'codex' }))
      .toEqual({ ok: true, mode: 'default' })
    expect(permissionWithinCaller('full_access', ['default', 'auto_review'], { callerProvider: 'codex', targetProvider: 'codex' }))
      .toEqual({ ok: true, mode: 'auto_review' })
    expect(permissionWithinCaller('full_access', ['full_access'], { callerProvider: 'claude', targetProvider: 'rotom' }))
      .toEqual({ ok: true, mode: 'full_access' })
  })

  it('fails admission closed for unknown Providers and Provider reviewer mismatches', () => {
    const codex = ['default', 'auto_review', 'full_access'] as const
    expect(permissionWithinCaller('auto_review', codex, { callerProvider: 'claude', targetProvider: 'codex' }))
      .toMatchObject({ ok: false })
    expect(permissionWithinCaller('auto_review', ['auto_review'], { callerProvider: 'claude', targetProvider: 'qoder' }))
      .toMatchObject({ ok: false })
    expect(permissionWithinCaller('default', ['default'], { callerProvider: 'unknown', targetProvider: 'claude' }))
      .toMatchObject({ ok: false })
    expect(permissionWithinCaller('default', ['default'], { callerProvider: 'claude', targetProvider: 'unknown' }))
      .toMatchObject({ ok: false })
    expect(permissionWithinCaller('default', ['default'], { callerProvider: 'pi', targetProvider: 'claude' }))
      .toMatchObject({ ok: false })
  })
})
