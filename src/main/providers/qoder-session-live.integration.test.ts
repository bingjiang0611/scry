import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { createQoderSessionPool, qoderIdleWindowMs } from './qoder-session-pool'
import type { ProviderSessionReleaseReason } from '../../host-runtime/provider-sessions/session-registry'

/**
 * C1/G4 live check against the real Qoder CLI. Skipped unless `SCRY_LIVE_QODER=1`: it starts Provider
 * processes, needs a logged-in Qoder home and waits out a real idle window.
 *
 * What it proves that the unit tests cannot: the second turn is served by the process the first one
 * started, the shared two-minute idle window really ends it, and the turn after the release continues
 * the same native session.
 */
const live = process.env.SCRY_LIVE_QODER === '1' ? describe : describe.skip

/**
 * The live checks never touch the real Qoder home. Only the login material is copied; the CLI keeps
 * its own state in the copy.
 */
function liveHome(): { home: string; configDir: string } {
  const home = mkdtempSync(join(tmpdir(), 'scry-live-qoder-home-'))
  const configDir = join(home, '.qoder')
  mkdirSync(configDir, { recursive: true })
  for (const name of ['.auth', 'installation_id', 'settings.json', 'state.json', 'umid-cache.json']) {
    const source = join(userInfo().homedir, '.qoder', name)
    // `.auth` is a directory of login material; the rest are single files.
    if (existsSync(source)) cpSync(source, join(configDir, name), { recursive: true })
  }
  return { home, configDir }
}

/** Points the adapter at the copy, and puts the real config dir back when the case ends. */
function useQoderConfigDir(configDir: string): void {
  const previous = process.env.QODER_CONFIG_DIR
  process.env.QODER_CONFIG_DIR = configDir
  cleanup.push(() => {
    if (previous === undefined) delete process.env.QODER_CONFIG_DIR
    else process.env.QODER_CONFIG_DIR = previous
  })
}

const roots: string[] = []
const cleanup: Array<() => Promise<void> | void> = []

afterAll(async () => {
  for (const step of cleanup.splice(0)) await step()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'scry-live-qoder-'))
  roots.push(root)
  const cwd = join(root, 'project')
  execFileSync('mkdir', ['-p', cwd])
  execFileSync('git', ['init', '-q'], { cwd })
  writeFileSync(join(cwd, 'README.md'), '# live\n')
  execFileSync('git', ['add', '.'], { cwd })
  execFileSync('git', ['-c', 'user.email=live@example.invalid', '-c', 'user.name=live', 'commit', '-qm', 'init'], { cwd })
  return cwd
}

/** The Qoder processes this test owns; reuse and release are read from `ps`, not from a log. */
function livePids(): number[] {
  const out = execFileSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8' })
  return out.split('\n')
    .filter((line) => line.includes('qoder') && !line.includes('ps -axww'))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .filter((pid) => Number.isFinite(pid))
}

live('Qoder session layer against the real CLI', () => {
  it('reuses the process, releases it when idle, and continues the same session', async () => {
    const { createQoderAdapter } = await import('./qoder')
    const isolated = liveHome()
    useQoderConfigDir(isolated.configDir)
    const cwd = workspace()
    const opened: string[] = []
    const released: Array<{ key: string; reason: ProviderSessionReleaseReason }> = []
    const native: string[] = []
    const sessions = createQoderSessionPool({
      provider: 'qoder',
      idleMs: qoderIdleWindowMs(process.env),
      observer: {
        onOpened: (key) => { opened.push(key) },
        onNativeSessionId: (_key, id) => { native.push(id) },
        onReleased: (key, reason) => { released.push({ key, reason }) }
      }
    })
    useQoderConfigDir(isolated.configDir)
    const adapter = createQoderAdapter(isolated.home, { qoderSessions: sessions })
    cleanup.push(async () => { await adapter.dispose?.(); await sessions.disposeAll() })

    const events: Array<{ stage: string; text?: string }> = []
    let nativeSessionId: string | undefined
    const run = async (runId: string, prompt: string, resume?: string): Promise<string> => {
      const handle = adapter.run({
        runId, prompt, cwd, attachments: [], permissionMode: 'full_access',
        ...(resume ? { resume } : {}),
        emit: (event: { stage: string; text?: string }) => { events.push(event) },
        onExternalSessionId: (id: string) => { nativeSessionId = id }
      })
      await handle.promise
      return events.filter((event) => event.stage === 'text').map((event) => event.text ?? '').join('')
    }

    try {
      const first = await run('live-q1', 'Reply with exactly QODER_ONE and nothing else.')
      expect(first).toContain('QODER_ONE')
      expect(nativeSessionId).toBeTruthy()
      const pidsAfterFirst = livePids()
      expect(pidsAfterFirst.length).toBeGreaterThan(0)

      const second = await run('live-q2', 'Reply with exactly QODER_TWO and nothing else.', nativeSessionId)
      expect(second).toContain('QODER_TWO')
      expect(livePids().sort()).toEqual(pidsAfterFirst.sort())
      expect(opened).toHaveLength(1)

      // G4: the pool asks the capability table for `qoder`, so this is the two-minute window.
      expect(qoderIdleWindowMs({})).toBe(2 * 60_000)
      await new Promise((resolve) => setTimeout(resolve, 2 * 60_000 + 15_000))
      expect(released.map((entry) => entry.reason)).toEqual(['idle'])
      expect(livePids()).toEqual([])

      const third = await run('live-q3',
        'Which token did you reply with in your first message? Reply with only that token.', nativeSessionId)
      expect(third).toContain('QODER_ONE')
    } finally {
      await adapter.dispose?.()
      await sessions.disposeAll()
    }
  }, 10 * 60_000)

  // C4 against the real CLI: a native session the Provider cannot find is refused, and the fresh
  // session the host opens still answers about the earlier turn because it got the handoff.
  it('classifies a missing session and answers from the handoff in a new session', async () => {
    const { createQoderAdapter } = await import('./qoder')
    const isolated = liveHome()
    useQoderConfigDir(isolated.configDir)
    const cwd = workspace()
    const sessions = createQoderSessionPool({
      provider: 'qoder',
      idleMs: qoderIdleWindowMs(process.env)
    })
    const adapter = createQoderAdapter(isolated.home, { qoderSessions: sessions })
    cleanup.push(async () => { await adapter.dispose?.(); await sessions.disposeAll() })
    const events: Array<{ stage: string; text?: string }> = []
    const run = async (
      runId: string, prompt: string,
      options: { resume?: string; historicalContext?: { text: string; contentHash: string } } = {}
    ): Promise<{ text: string; failure: Error | undefined }> => {
      const handle = adapter.run({
        runId, prompt, cwd, attachments: [], permissionMode: 'full_access',
        ...(options.resume ? { resume: options.resume } : {}),
        ...(options.historicalContext ? { historicalContext: options.historicalContext } : {}),
        emit: (event: { stage: string; text?: string }) => { events.push(event) },
        onExternalSessionId: () => {}
      })
      const failure = await handle.promise.then(() => undefined, (error: Error) => error)
      return { text: events.filter((event) => event.stage === 'text').map((event) => event.text ?? '').join(''), failure }
    }

    const missing = '00000000-0000-4000-8000-000000000000'
    const lost = await run('live-q-missing', 'Reply with exactly QODER_MISSING.', { resume: missing })
    expect(lost.failure).toBeInstanceOf(Error)
    const reason = lost.failure?.message ?? ''
    const { decideResumeFallback } = await import('../conversation-resume-fallback')
    const { withResumeFailureCode } = await import('./provider-resume-failure')
    expect(decideResumeFallback({
      providerId: 'qoder', resumeSessionId: missing, alreadyFallback: false,
      detail: withResumeFailureCode('qoder', reason)
    }).fallback).toBe(true)

    const handoff = '用户: Reply with exactly QODER_ONE and nothing else.\n助手: QODER_ONE'
    const reopened = await run('live-q-handoff',
      'Which token did you reply with in your first message? Reply with only that token.',
      { historicalContext: { text: handoff, contentHash: createHash('sha256').update(handoff).digest('hex') } })
    expect(reopened.failure).toBeUndefined()
    expect(reopened.text).toContain('QODER_ONE')
  }, 8 * 60_000)
})