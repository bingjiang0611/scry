import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { describe, expect, it, onTestFailed, vi } from 'vitest'
import type { TraceEvent } from '../../shared/trace'
import { withProbeFixture } from './pi-rpc.fixture'
import { createPiAdapter } from './pi'
import { PiRunDiagnostics } from './pi-run-diagnostics'

describe('Pi run diagnostic integration', () => {
  it.each([
    ['get_state', 'initial_state'], ['prompt', 'prompt_response']
  ] as const)('diagnoses a live RPC child withholding %s without ending or resending the run', async (command, phase) => {
    await withProbeFixture(async (profile, cwd) => {
      writeFileSync(join(cwd, `hold-${command}`), '')
      const diagnosticPath = join(cwd, 'diagnostics.json')
      const diagnostics = new PiRunDiagnostics(diagnosticPath)
      const adapter = createPiAdapter({ listProfiles: async () => [profile], resolveProfile: async () => profile, diagnostics })
      const events: TraceEvent[] = []
      let checkpoint!: () => void
      const waiting = new Promise<void>(resolve => { checkpoint = resolve })
      const handle = adapter.run({
        runId: 'diagnostic-hold', prompt: 'private-prompt-not-for-diagnostics', cwd, agentProfileId: profile.id,
        attachments: [], permissionMode: 'full_access', emit(event) {
          events.push(event)
          if (event.text?.includes('held RPC checkpoint')) checkpoint()
        }
      })
      try {
        await Promise.race([waiting, handle.promise.then(() => { throw new Error('run ended before held RPC') })])
        await diagnostics.flush()
        const content = readFileSync(diagnosticPath, 'utf8')
        const snapshot = JSON.parse(content).runs[0]
        expect(snapshot).toMatchObject({ runId: 'diagnostic-hold', phase, agentStarted: false, agentSettled: false, backgroundPending: false })
        expect(snapshot.rpcPid).toBe(Number(readFileSync(join(cwd, 'pid'), 'utf8')))
        expect(snapshot.history.map((entry: { phase: string }) => entry.phase)).toContain('environment')
        expect(content).not.toContain('private-prompt-not-for-diagnostics')
        expect(content).not.toContain(cwd)
        expect(existsSync(join(cwd, 'fixture-session.jsonl'))).toBe(false)
        expect(events.some(event => event.stage === 'result')).toBe(false)
        expect(readFileSync(join(cwd, 'commands'), 'utf8').split('\n').filter(value => value === command)).toHaveLength(1)
      } finally {
        handle.forceKill?.()
        await handle.promise.catch(() => undefined)
        await adapter.dispose?.()
      }
      // The production stop contract resolves an interrupted result; it does not reject.
      expect(JSON.parse(readFileSync(diagnosticPath, 'utf8')).runs[0]).toMatchObject({
        phase: 'provider_returned', providerStatus: 'interrupted', stopRequested: true
      })
    })
  })

  it.each(['continue', 'interrupt', 'transport-exit'] as const)('settles the answer while a child runs, then reports it: %s', async (action) => {
    await withProbeFixture(async (profile, cwd) => {
      const diagnosticPath = join(cwd, 'diagnostics.json')
      const diagnostics = new PiRunDiagnostics(diagnosticPath)
      const adapter = createPiAdapter({ listProfiles: async () => [profile], resolveProfile: async () => profile, diagnostics })
      const events: TraceEvent[] = []
      const wakes: string[] = []
      const startedAt = Date.now()
      onTestFailed(() => {
        const commands = join(cwd, 'commands')
        console.error('Pi idle-child lifecycle evidence', JSON.stringify({ action, elapsedMs: Date.now() - startedAt,
          events: events.map(event => ({ stage: event.stage, ms: Date.parse(event.ts) - startedAt })).slice(-24),
          commands: existsSync(commands) ? readFileSync(commands, 'utf8').slice(-4000) : 'not created' }))
      })
      let checkpoint!: () => void
      const waiting = new Promise<void>(resolve => { checkpoint = resolve })
      const handle = adapter.run({
        runId: 'background', prompt: 'background-child', cwd, agentProfileId: profile.id,
        attachments: [], permissionMode: 'full_access',
        onBackgroundWake(wake) { wakes.push(wake.reason) },
        emit(event) {
          events.push(event)
          if (event.text?.includes('child waiting checkpoint')) checkpoint()
        }
      })
      // C3 makes `interrupt` after the answer meaningless: the run is already settled. The action is
      // still the user's way to stop a live run, so it is sent while the run is live.
      if (action === 'interrupt') handle.interrupt()
      // Only `continue` lets the child report normally; the other two lose the process.
      const expectsWake = action === 'continue'
      try {
        if (action !== 'interrupt') await Promise.race([waiting, handle.promise.then(() => { throw new Error('run ended before child checkpoint') })])
        if (action !== 'interrupt') expect(events.filter(event => event.backgroundWork).at(-1)?.backgroundWork).toMatchObject({
          providerId: 'pi', phase: 'waiting', taskStop: 'unavailable', tasks: [{ taskId: 'child-1', description: 'worker' }]
        })
        expect(events.some(event => event.stage === 'result')).toBe(false)
        await diagnostics.flush()
        if (action === 'interrupt') return
        // C3: the answer settles while the child still runs, so the run is settled here and the
        // pending child is reported as evidence for the host's wake rather than as run ownership.
        expect(JSON.parse(readFileSync(diagnosticPath, 'utf8')).runs[0]).toMatchObject({
          agentStarted: true, agentEnded: true, agentSettled: true, nativeIdle: false, backgroundPending: true,
          lastNativeLifecycle: 'agent_settled'
        })
        {
          // A missing reader must fail the fixture, not block Vitest's event loop
          // indefinitely inside writeFileSync on a FIFO.
          const release = spawnSync('/bin/sh', ['-c', 'printf "%s\\n" "$1" > "$2"', 'release-child',
            action === 'transport-exit' ? 'exit' : 'continue', join(cwd, 'release-child')], { timeout: 2_000 })
          expect(release.error).toBeUndefined()
          expect(release.status).toBe(0)
        }
        if (action === 'transport-exit') {
          // The answer settled before the transport died, so the run is a completed result: a later
          // exit belongs to the kept process, not to a promise that already returned.
          await expect(handle.promise).resolves.toMatchObject({ status: 'completed' })
          // The exit is external evidence and arrives after the answer; wait for the loss to be
          // projected instead of reading the last event from before it.
          await vi.waitFor(() => {
            const backgroundWork = events.filter(event => event.backgroundWork).at(-1)?.backgroundWork
            expect(backgroundWork).toMatchObject({
              phase: 'inactive', taskStop: 'unavailable',
              tasks: [{ taskId: 'child-1', state: 'lost', canStop: false, canInspect: false }]
            })
            // Loss is its own state; only an ordinary clearWidget downgrades a live row to unconfirmed.
            expect(backgroundWork?.tasks.find(task => task.taskId === 'child-1')?.status).toBeUndefined()
          }, { timeout: 3_000 })
          // The answer's result was already delivered; the exit cannot take it back or invent one.
          expect(events.filter(event => event.stage === 'result')).toHaveLength(1)
        } else await expect(handle.promise).resolves.toMatchObject({ status: 'completed' })
        if (expectsWake) {
          // The child's completion is the host's wake, not more output in the answered run.
          await vi.waitFor(() => expect(wakes).toEqual(['terminal']), { timeout: 5_000 })
          expect(events.filter(event => event.stage === 'result')).toHaveLength(1)
          await diagnostics.flush()
          expect(JSON.parse(readFileSync(diagnosticPath, 'utf8')).runs[0]).toMatchObject({
            // The run returned at the answer; the child was still pending then, and the wake carries it.
            phase: 'provider_returned', providerStatus: 'completed', agentSettled: true, nativeIdle: false, backgroundPending: true,
            lastNativeLifecycle: 'agent_settled'
          })
        }
      } finally {
        handle.forceKill?.()
        await handle.promise.catch(() => undefined)
        await adapter.dispose?.()
      }
    })
  })

  it('keeps unlinked native task notifications as bounded classified diagnostics without raw evidence', async () => {
    await withProbeFixture(async (profile, cwd) => {
      const diagnosticPath = join(cwd, 'diagnostics.json')
      const diagnostics = new PiRunDiagnostics(diagnosticPath)
      const adapter = createPiAdapter({ listProfiles: async () => [profile], resolveProfile: async () => profile, diagnostics })
      const events: TraceEvent[] = []
      const wakes: string[] = []
      const handle = adapter.run({
        runId: 'diagnostic-private-notify', prompt: 'private-notify-fixture', cwd, agentProfileId: profile.id,
        attachments: [], permissionMode: 'full_access',
        onBackgroundWake(wake) { wakes.push(wake.reason) },
        emit(event) { events.push(event) }
      })
      try {
        await expect(handle.promise).resolves.toMatchObject({ status: 'completed' })
        await diagnostics.flush()
        const content = readFileSync(diagnosticPath, 'utf8')
        const records = JSON.parse(content).unlinkedNotifications
        expect(records).toEqual([
          expect.objectContaining({ category: 'unmatched', count: 1 }),
          expect.objectContaining({ category: 'no_reference', count: 1 })
        ])
        for (const record of records) {
          expect(Object.keys(record).sort()).toEqual(['at', 'category', 'count'])
          expect(Number.isNaN(Date.parse(record.at))).toBe(false)
        }
        for (const fragment of ['SECRET', 'ghost-secret-id', 'known-run', 'raw diagnostics', 'nameless']) {
          expect(content).not.toContain(fragment)
        }
        expect(wakes).toEqual([])
        const work = events.filter(event => event.backgroundWork).map(event => event.backgroundWork!)
        expect(work.some(item => item.tasks.some(task => task.taskId === 'ghost-secret-id' || task.taskId === 'ghost'))).toBe(false)
        expect(work.some(item => item.tasks.some(task => task.taskId === 'known-run' && task.state === 'complete'))).toBe(true)
        expect(JSON.stringify(events)).not.toContain('SECRET')
        expect(JSON.stringify(events)).not.toContain('ghost-secret-id')
      } finally {
        handle.forceKill?.()
        await handle.promise.catch(() => undefined)
        await adapter.dispose?.()
      }
    })
  })

})
