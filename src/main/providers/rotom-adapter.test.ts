import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { TraceEvent } from '../../shared/trace'
import { createRotomAdapter } from './pi'
import { withFixture, withRotomFixture } from './pi-test-fixture'

describe('Rotom Provider adapter', () => {
  it('refuses unverified Rotom catalog, fork and fresh-run launches before executing any process', async () => {
    await withFixture(async (candidate, cwd) => {
      const profile = { ...candidate, id: 'rotom:default', providerId: 'rotom' as const }
      const adapter = createRotomAdapter({ listProfiles: async () => [profile], resolveProfile: async () => profile })
      const context = { providerId: 'rotom' as const, agentProfileId: profile.id, cwd }
      try {
        const controls = await adapter.runControls!.read(context)
        expect.soft(controls).toMatchObject({ state: 'unknown', data: null, reason: expect.stringContaining('Rotom launcher') })
        await expect.soft(adapter.forkSession!.fork({
          ...context, sourceSessionId: 'pi-session-1', sourceRunId: 'original',
          sourceProviderTurnId: 'active-user', sourceForkTurnId: 'active-user'
        })).rejects.toThrow('Rotom launcher')
        await expect.soft(adapter.run({
          ...context, runId: 'first', prompt: 'must not be sent', attachments: [],
          permissionMode: 'full_access', emit: vi.fn()
        }).promise).rejects.toThrow('Rotom launcher')
        expect(existsSync(join(cwd, 'fixture-starts'))).toBe(false)
      } finally {
        await adapter.dispose?.()
      }
    })
  })

  it('revalidates the package and replaces stale catalog and session processes after a runtime edit', async () => {
    await withRotomFixture(async (profile, cwd) => {
      const adapter = createRotomAdapter({ listProfiles: async () => [profile], resolveProfile: async () => profile })
      const context = { providerId: 'rotom' as const, agentProfileId: profile.id, cwd }
      const run = (runId: string, resume?: string) => adapter.run({
        ...context, runId, prompt: runId, resume, attachments: [], permissionMode: 'full_access', emit: vi.fn()
      }).promise
      const starts = () => readFileSync(join(cwd, 'fixture-starts'), 'utf8').trim().split('\n')
      const runtime = join(cwd, 'runtime', 'launch.mjs')
      try {
        await expect(adapter.runControls!.read(context)).resolves.toMatchObject({ state: 'ready' })
        const first = await run('first')
        expect(starts()).toHaveLength(2)
        writeFileSync(runtime, 'export const upgraded = true\n')
        await expect(adapter.runControls!.read(context)).resolves.toMatchObject({ state: 'ready' })
        await expect(run('second', first.externalSessionId)).resolves.toMatchObject({ status: 'completed' })
        expect.soft(starts()).toHaveLength(4)
        unlinkSync(runtime)
        await expect.soft(adapter.runControls!.read(context)).resolves.toMatchObject({ state: 'unknown', data: null })
        await expect.soft(run('third', first.externalSessionId)).rejects.toThrow('Rotom launcher')
        expect(starts()).toHaveLength(4)
      } finally {
        await adapter.dispose?.()
      }
    })
  }, 15_000)

  it('runs Rotom under its own Provider identity and keeps the session key separate from Pi', async () => {
    await withRotomFixture(async (profile, cwd) => {
      const events: TraceEvent[] = []
      const opened: Array<{ key: string; provider: string }> = []
      const released: Array<{ key: string }> = []
      const adapter = createRotomAdapter({
        listProfiles: async () => [profile],
        resolveProfile: async () => profile,
        sessions: {
          onOpened: (key, provider) => opened.push({ key, provider }),
          onReleased: (key) => released.push({ key })
        }
      })
      const run = (runId: string, resume?: string) => adapter.run({
        runId, prompt: runId, cwd, resume, agentProfileId: profile.id,
        attachments: [], permissionMode: 'full_access', emit: (event) => events.push(event)
      }).promise
      try {
        const first = await run('rotom-first')
        expect(first).toMatchObject({ status: 'completed', externalSessionId: 'pi-session-1' })
        expect(events.filter((event) => event.kind === 'harness' && event.stage === 'result').at(-1))
          .toMatchObject({ providerId: 'rotom', usageSource: 'pi_rpc' })
        expect(events.filter((event) => 'providerId' in event && event.providerId != null)
          .every((event) => 'providerId' in event && event.providerId === 'rotom')).toBe(true)
        expect(opened).toContainEqual({ key: expect.stringMatching(/^rotom:/), provider: 'rotom' })
        expect(opened.every((entry) => entry.key.startsWith('rotom:'))).toBe(true)

        await expect(run('rotom-second', first.externalSessionId)).resolves.toMatchObject({ status: 'completed' })
        expect(readFileSync(join(cwd, 'fixture-starts'), 'utf8').trim().split('\n')).toHaveLength(1)
        await adapter.invalidateContext?.({
          providerId: 'rotom', agentProfileId: profile.id, cwd, externalSessionId: first.externalSessionId
        })
        expect(released.some((entry) => entry.key.startsWith('rotom:'))).toBe(true)
        await expect(run('rotom-third', first.externalSessionId)).resolves.toMatchObject({ status: 'completed' })
        expect(readFileSync(join(cwd, 'fixture-starts'), 'utf8').trim().split('\n')).toHaveLength(2)
      } finally {
        await adapter.dispose?.()
      }
    })
  }, 15_000)

  it('does not resolve a Pi profile or a wrong agentProfileId for Rotom', async () => {
    await withRotomFixture(async (profile, cwd) => {
      const adapter = createRotomAdapter({
        listProfiles: async () => [profile],
        resolveProfile: async (id) => id === profile.id ? profile : undefined
      })
      try {
        await expect(adapter.run({
          runId: 'rotom-no-profile', prompt: 'hello', cwd, agentProfileId: 'pi:missing',
          attachments: [], permissionMode: 'full_access', emit: vi.fn()
        }).promise).rejects.toThrow('Rotom Agent Profile 不存在')
      } finally {
        await adapter.dispose?.()
      }
    })
  }, 15_000)

  it('describes Rotom run controls without reusing Pi product copy', async () => {
    await withRotomFixture(async (profile, cwd) => {
      const adapter = createRotomAdapter({
        listProfiles: async () => [profile],
        resolveProfile: async () => profile
      })
      try {
        const controls = await adapter.runControls!.read({ providerId: 'rotom', agentProfileId: profile.id, cwd })
        expect(controls).toMatchObject({ providerId: 'rotom', state: 'ready' })
        expect((controls.data as { permissions: Array<{ description: string }> }).permissions[0]?.description)
          .toContain('Rotom 没有内置沙箱')
      } finally {
        await adapter.dispose?.()
      }
    })
  }, 15_000)
})
