import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { isLegacyRotomReadProfile, resolveLegacyRotomBinding, type LegacyRotomBindingDeps } from './legacy-rotom-binding'
import type { Conversation } from '../shared/conversation'
import { createPiProfileRuntime } from './bootstrap/pi-profiles'

const continuationKey = `pi:${'a'.repeat(64)}`
const cwd = '/tmp/project'
const nativeSessionId = '11111111-1111-4111-8111-111111111111'

function conversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    version: 1, id: 'conversation-1', cwd, revision: 0,
    bindings: [{
      id: 'legacy-binding', providerId: 'pi', agentProfileId: 'pi:rotom',
      continuationKey, nativeSessionId
    }],
    turns: [],
    ...overrides
  }
}

function deps(overrides: Partial<LegacyRotomBindingDeps> = {}): LegacyRotomBindingDeps {
  return {
    resolveLegacyRotomProfile: async (id) => id === 'pi:rotom' ? { id: 'rotom:default' } : undefined,
    verifyNativeSession: async () => true,
    unsettledRuns: () => [],
    ...overrides
  }
}

describe('legacy Rotom binding migration', () => {
  it('migrates an idle, Scry-managed, identity-verified legacy binding to the Rotom identity', async () => {
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation(), providerId: 'rotom', agentProfileId: 'rotom:default' }, deps()
    )).resolves.toEqual({
      status: 'migrate', bindingId: 'legacy-binding', nativeSessionId, successorProfileId: 'rotom:default'
    })
  })

  it('keeps plain Pi, unknown origin, busy, unverified and ambiguous legacy bindings out of continuation', async () => {
    // Plain Pi is not a Rotom identity.
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation({ bindings: [{
        id: 'plain', providerId: 'pi', agentProfileId: 'pi:default', continuationKey, nativeSessionId: '22222222-2222-4222-8222-222222222222'
      }] }), providerId: 'rotom', agentProfileId: 'rotom:default' }, deps()
    )).resolves.toEqual({ status: 'none' })

    // A legacy target never falls back to sending as plain Pi.
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation(), providerId: 'pi', agentProfileId: 'pi:rotom' }, deps()
    )).resolves.toMatchObject({ status: 'blocked' })

    // Adopted history without a managed continuation identity is read-only.
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation({ bindings: [{
        id: 'adopted', providerId: 'pi', agentProfileId: 'pi:rotom',
        continuationKey: 'unverified-legacy:abc', nativeSessionId
      }] }), providerId: 'rotom', agentProfileId: 'rotom:default' }, deps()
    )).resolves.toMatchObject({ status: 'blocked' })

    // A still-running legacy run keeps ownership.
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation(), providerId: 'rotom', agentProfileId: 'rotom:default' },
      deps({ unsettledRuns: () => [{ runId: 'run-old', providerId: 'pi', agentProfileId: 'pi:rotom', cwd, externalSessionId: nativeSessionId }] })
    )).resolves.toMatchObject({ status: 'blocked' })

    // Missing or mismatched native identity keeps history read-only.
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation(), providerId: 'rotom', agentProfileId: 'rotom:default' },
      deps({ verifyNativeSession: async () => false })
    )).resolves.toMatchObject({ status: 'blocked' })

    // Without a verified Rotom runtime the old profile cannot migrate.
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation(), providerId: 'rotom', agentProfileId: 'rotom:default' },
      deps({ resolveLegacyRotomProfile: async () => undefined })
    )).resolves.toMatchObject({ status: 'blocked' })

    // Ambiguous legacy bindings never merge automatically.
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation({ bindings: [
        { id: 'one', providerId: 'pi', agentProfileId: 'pi:rotom', continuationKey, nativeSessionId },
        { id: 'two', providerId: 'pi', agentProfileId: 'pi:rotom', continuationKey, nativeSessionId }
      ] }), providerId: 'rotom', agentProfileId: 'rotom:default' }, deps()
    )).resolves.toMatchObject({ status: 'blocked' })

    // An already-present Rotom writer prevents a second writer.
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation({ bindings: [
        { id: 'legacy-binding', providerId: 'pi', agentProfileId: 'pi:rotom', continuationKey, nativeSessionId },
        { id: 'new', providerId: 'rotom', agentProfileId: 'rotom:default', continuationKey: `rotom:${'b'.repeat(64)}`, nativeSessionId }
      ] }), providerId: 'rotom', agentProfileId: 'rotom:default' }, deps()
    )).resolves.toMatchObject({ status: 'blocked' })
  })

  it('maps a custom Pi profile only after its executable is verified as the Rotom package', async () => {
    const custom = conversation({ bindings: [{
      id: 'custom', providerId: 'pi', agentProfileId: 'pi:0123456789abcdef',
      continuationKey, nativeSessionId
    }] })
    await expect(resolveLegacyRotomBinding(
      { conversation: custom, providerId: 'rotom', agentProfileId: 'rotom:0123456789abcdef' },
      deps({ resolveLegacyRotomProfile: async (id) => id === 'pi:0123456789abcdef' ? { id: 'rotom:0123456789abcdef' } : undefined })
    )).resolves.toMatchObject({ status: 'migrate', bindingId: 'custom' })
    // Same-named profile without verified Rotom source is not merged.
    await expect(resolveLegacyRotomBinding(
      { conversation: custom, providerId: 'rotom', agentProfileId: 'rotom:0123456789abcdef' }, deps()
    )).resolves.toEqual({ status: 'none' })
  })

  it('passes the legacy Rotom proof to native session verification for default and custom profiles', async () => {
    const calls: Array<{ cwd: string; nativeSessionId: string; legacyRotom: boolean }> = []
    const verifyNativeSession = async (input: { cwd: string; nativeSessionId: string; legacyRotom: boolean }) => {
      calls.push(input)
      return true
    }
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation(), providerId: 'rotom', agentProfileId: 'rotom:default' },
      deps({ verifyNativeSession })
    )).resolves.toMatchObject({ status: 'migrate' })
    const custom = conversation({ bindings: [{
      id: 'custom', providerId: 'pi', agentProfileId: 'pi:0123456789abcdef', continuationKey, nativeSessionId
    }] })
    await expect(resolveLegacyRotomBinding(
      { conversation: custom, providerId: 'rotom', agentProfileId: 'rotom:0123456789abcdef' },
      deps({
        resolveLegacyRotomProfile: async (id) => id === 'pi:0123456789abcdef' ? { id: 'rotom:0123456789abcdef' } : undefined,
        verifyNativeSession
      })
    )).resolves.toMatchObject({ status: 'migrate' })
    expect(calls).toEqual([
      { cwd, nativeSessionId, legacyRotom: true },
      { cwd, nativeSessionId, legacyRotom: true }
    ])
  })

  it('recognizes canonical pi:rotom and verified custom legacy profiles for read-only history', async () => {
    const root = mkdtempSync(join(tmpdir(), 'scry-legacy-profile-'))
    try {
      const pkg = join(root, 'rotom-pkg')
      mkdirSync(join(pkg, 'bin'), { recursive: true })
      mkdirSync(join(pkg, 'runtime'), { recursive: true })
      writeFileSync(join(pkg, 'package.json'), JSON.stringify({
        name: '@bingjiang0611/rotom', version: '0.1.25', bin: { rotom: 'bin/rotom' }
      }))
      const launcher = join(pkg, 'bin', 'rotom')
      writeFileSync(launcher, '#!/bin/sh\nexit 0\n')
      chmodSync(launcher, 0o755)
      writeFileSync(join(pkg, 'runtime', 'launch-runtime.mjs'), 'export const v = 1\n')
      const executable = realpathSync(launcher)
      const digest = createHash('sha256').update(executable).digest('hex').slice(0, 16)
      const userDataDir = join(root, 'userData')
      mkdirSync(userDataDir, { recursive: true })
      writeFileSync(join(userDataDir, 'pi-agent-profiles.json'), JSON.stringify([
        { id: `pi:${digest}`, label: 'Pi · Rotom', executable }
      ]))
      const runtime = createPiProfileRuntime({ userDataDir })
      const resolve = async (id: string) => {
        const profile = await runtime.resolveLegacyRotomProfile(id)
        return profile ? { id: profile.id } : undefined
      }
      expect(await isLegacyRotomReadProfile('pi:rotom', resolve)).toBe(true)
      expect(await isLegacyRotomReadProfile(`pi:${digest}`, resolve)).toBe(true)
      expect(await isLegacyRotomReadProfile('pi:default', resolve)).toBe(false)
      expect(await isLegacyRotomReadProfile('pi:ffffffffffffffff', resolve)).toBe(false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('does not let an unresolved legacy pi:rotom binding block another verified Rotom profile', async () => {
    const mixed = conversation({ bindings: [
      { id: 'legacy-default', providerId: 'pi', agentProfileId: 'pi:rotom', continuationKey, nativeSessionId },
      { id: 'custom', providerId: 'pi', agentProfileId: 'pi:0123456789abcdef', continuationKey, nativeSessionId }
    ] })
    await expect(resolveLegacyRotomBinding(
      { conversation: mixed, providerId: 'rotom', agentProfileId: 'rotom:0123456789abcdef' },
      deps({ resolveLegacyRotomProfile: async (id) => id === 'pi:0123456789abcdef' ? { id: 'rotom:0123456789abcdef' } : undefined })
    )).resolves.toMatchObject({ status: 'migrate', bindingId: 'custom' })
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation(), providerId: 'rotom', agentProfileId: 'rotom:0123456789abcdef' },
      deps({ resolveLegacyRotomProfile: async () => undefined })
    )).resolves.toEqual({ status: 'none' })
    await expect(resolveLegacyRotomBinding(
      { conversation: conversation(), providerId: 'rotom', agentProfileId: 'rotom:default' },
      deps({ resolveLegacyRotomProfile: async () => undefined })
    )).resolves.toMatchObject({ status: 'blocked' })
  })
})
