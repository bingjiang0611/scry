import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { ProviderBackgroundLostRecord, ProviderSessionReleaseReason } from '../../host-runtime/provider-sessions/session-registry'
import { decideResumeFallback } from '../conversation-resume-fallback'
import { INPUT_NOT_ATTEMPTED_REASON } from './historical-input'

/**
 * C1/G4 live check against the real `codex` CLI. It is skipped unless `SCRY_LIVE_CODEX=1`, because it
 * starts Provider processes, needs a logged-in Codex home and waits out a real idle window.
 *
 * What it proves that the unit tests cannot: a second turn reuses the process the first one started
 * (no `thread/resume`), an idle release really ends that process, and the turn after the release
 * continues the same native session with its earlier context.
 */
const live = process.env.SCRY_LIVE_CODEX === '1' ? describe : describe.skip

const roots: string[] = []
const cleanup: Array<() => Promise<void> | void> = []

afterAll(async () => {
  for (const step of cleanup.splice(0)) await step()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'scry-live-codex-'))
  roots.push(root)
  const cwd = join(root, 'project')
  execFileSync('mkdir', ['-p', cwd])
  execFileSync('git', ['init', '-q'], { cwd })
  writeFileSync(join(cwd, 'README.md'), '# live\n')
  execFileSync('git', ['add', '.'], { cwd })
  execFileSync('git', ['-c', 'user.email=live@example.invalid', '-c', 'user.name=live', 'commit', '-qm', 'init'], { cwd })
  return cwd
}

type Adapter = Awaited<ReturnType<typeof import('./codex')['createCodexAdapter']>>

interface Turn {
  text: string
  nativeSessionId: string | undefined
  /** The live receipt the adapter produced, read from the handle: the run result carries no receipt. */
  receipt: ReturnType<NonNullable<ReturnType<Adapter['run']>['getInputReceipt']>>
  failure: Error | undefined
}

async function turn(
  adapter: Adapter,
  input: { runId: string; cwd: string; prompt: string; resume?: string }
): Promise<Turn> {
  const events: Array<{ stage: string; text?: string }> = []
  let nativeSessionId: string | undefined
  const handle = adapter.run({
    runId: input.runId,
    prompt: input.prompt,
    cwd: input.cwd,
    attachments: [],
    permissionMode: 'full_access',
    ...(input.resume ? { resume: input.resume } : {}),
    emit: (event: { stage: string; text?: string }) => { events.push(event) },
    onExternalSessionId: (id: string) => { nativeSessionId = id }
  })
  const failure = await handle.promise.then(() => undefined, (error: Error) => error)
  return {
    text: events.filter((event) => event.stage === 'text').map((event) => event.text ?? '').join(''),
    nativeSessionId: nativeSessionId ?? input.resume,
    receipt: handle.getInputReceipt?.(),
    failure
  }
}

/** The app-server processes this test owns; reuse and release are read from `ps`, not from a log. */
function livePids(): number[] {
  const out = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
  return out.split('\n')
    .filter((line) => line.includes('codex') && line.includes('app-server'))
    .map((line) => Number(line.trim().split(/\s+/)[0]))
    .filter((pid) => Number.isFinite(pid))
}

live('Codex session layer against the real CLI', () => {
  it('reuses the process, releases it when idle, and continues the same session', async () => {
    const { createCodexAdapter } = await import('./codex')
    const cwd = workspace()
    const opened: string[] = []
    const released: Array<{ key: string; reason: ProviderSessionReleaseReason }> = []
    const native: string[] = []
    const lost: ProviderBackgroundLostRecord[] = []
    // The production window is two minutes; asking for it here keeps the check on the real policy.
    const adapter = createCodexAdapter(undefined, homedir(), {
      onOpened: (key) => { opened.push(key) },
      onNativeSessionId: (_key, id) => { native.push(id) },
      onReleased: (key, reason) => { released.push({ key, reason }) },
      onBackgroundLost: (record) => { lost.push(record) }
    })
    cleanup.push(async () => { await adapter.dispose?.() })
    try {
      const first = await turn(adapter, { runId: 'live-1', cwd, prompt: 'Reply with exactly LIVE_ONE and nothing else.' })
      expect(first.text).toContain('LIVE_ONE')
      expect(first.nativeSessionId).toBeTruthy()
      const pidsAfterFirst = livePids()
      expect(pidsAfterFirst.length).toBeGreaterThan(0)

      // C1: the second turn goes to the process that already loaded this thread.
      const second = await turn(adapter, {
        runId: 'live-2', cwd, prompt: 'Reply with exactly LIVE_TWO and nothing else.',
        resume: first.nativeSessionId
      })
      expect(second.text).toContain('LIVE_TWO')
      expect(second.nativeSessionId).toBe(first.nativeSessionId)
      expect(livePids().sort()).toEqual(pidsAfterFirst.sort())
      expect(native.filter((id) => id === first.nativeSessionId).length).toBe(1)
      expect(opened).toHaveLength(1)

      // G4: two minutes of no activity really ends the process.
      await new Promise((resolve) => setTimeout(resolve, 2 * 60_000 + 15_000))
      expect(released).toEqual([{ key: opened[0], reason: 'idle' }])
      expect(livePids()).toEqual([])
      expect(lost).toEqual([])

      // The next message continues the same native session, so the earlier turn is still there.
      const third = await turn(adapter, {
        runId: 'live-3', cwd, resume: first.nativeSessionId,
        prompt: 'Which token did you reply with in your first message? Reply with only that token.'
      })
      expect(third.text).toContain('LIVE_ONE')
      expect(third.nativeSessionId).toBe(first.nativeSessionId)
    } finally {
      await adapter.dispose?.()
    }
  }, 10 * 60_000)

  // C4: the real refusal a release can cause must be classified as a resume failure, which is what
  // makes the host open a fresh session instead of stopping the turn.
  it('classifies a real missing session as a resume failure', async () => {
    const { createCodexAdapter } = await import('./codex')
    const cwd = workspace()
    const adapter = createCodexAdapter(undefined, homedir())
    cleanup.push(async () => { await adapter.dispose?.() })
    const missing = '00000000-0000-4000-8000-000000000000'
    const result = await turn(adapter, {
      runId: 'live-missing', cwd, resume: missing, prompt: 'Reply with exactly LIVE_MISSING.'
    })
    // The run must fail, and the receipt must carry the Provider's words, not the constructor
    // placeholder: the fallback below is only ever decided from this reason.
    expect(result.failure).toBeInstanceOf(Error)
    if (result.receipt?.status !== 'not_sent') throw new Error(`expected a not-sent receipt, got ${result.receipt?.status}`)
    expect(result.receipt.reason).not.toBe(INPUT_NOT_ATTEMPTED_REASON)
    expect(decideResumeFallback({
      providerId: 'codex', resumeSessionId: missing, alreadyFallback: false, detail: result.receipt.reason
    }).fallback).toBe(true)
    await adapter.dispose?.()
  }, 5 * 60_000)
})