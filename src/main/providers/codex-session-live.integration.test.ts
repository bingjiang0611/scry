import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { ProviderBackgroundLostRecord, ProviderSessionReleaseReason } from '../../host-runtime/provider-sessions/session-registry'
import { decideResumeFallback } from '../conversation-resume-fallback'
import { withResumeFailureCode } from './provider-resume-failure'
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

/**
 * The live checks never touch the real Codex home. Only the login file is copied; the CLI writes its
 * own state (including the session files the fallback case deletes) into the copy.
 */
function liveHome(): { home: string; codexHome: string } {
  const home = mkdtempSync(join(tmpdir(), 'scry-live-home-'))
  roots.push(home)
  const codexHome = join(home, '.codex')
  mkdirSync(codexHome, { recursive: true })
  // The test runner already gives each file a temporary HOME, so the login material has to come
  // from the real account, not from `homedir()`.
  copyFileSync(join(userInfo().homedir, '.codex', 'auth.json'), join(codexHome, 'auth.json'))
  return { home, codexHome }
}

/** Points the adapter at the copy, and puts the real home back when the case ends. */
function useCodexHome(codexHome: string): void {
  const previous = process.env.CODEX_HOME
  process.env.CODEX_HOME = codexHome
  cleanup.push(() => {
    if (previous === undefined) delete process.env.CODEX_HOME
    else process.env.CODEX_HOME = previous
  })
}

/** Deletes the session files of one native session, as losing the local copy of a session would. */
function removeSessionFiles(codexHome: string, nativeSessionId: string): number {
  const root = join(codexHome, 'sessions')
  const found: string[] = []
  const walk = (dir: string): void => {
    let names: string[]
    try { names = readdirSync(dir) } catch { return }
    for (const name of names) {
      const path = join(dir, name)
      if (statSync(path).isDirectory()) walk(path)
      // Rollout files are named after the session while the id under test is the thread, so the
      // content decides; the name check keeps the cheap case first.
      else if (name.includes(nativeSessionId) || readFileSync(path, 'utf8').includes(nativeSessionId)) found.push(path)
    }
  }
  walk(root)
  for (const path of found) unlinkSync(path)
  return found.length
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
  input: {
    runId: string; cwd: string; prompt: string; resume?: string
    /** C4: what the host hands a session it opens because the old one cannot be resumed. */
    historicalContext?: { text: string; contentHash: string }
  }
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
    ...(input.historicalContext ? { historicalContext: input.historicalContext } : {}),
    emit: (event: { stage: string; text?: string }) => { events.push(event) },
    onExternalSessionId: (id: string) => { nativeSessionId = id }
  })
  const failure = await handle.promise.then(() => undefined, (error: Error) => error)
  if (process.env.SCRY_LIVE_DEBUG === '1' && failure) console.error('LIVE_FAILURE', failure.message)
  return {
    text: events.filter((event) => event.stage === 'text' || event.stage === 'text_delta')
      .map((event) => event.text ?? '').join(''),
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
    const isolated = liveHome()
    useCodexHome(isolated.codexHome)
    const cwd = workspace()
    const opened: string[] = []
    const released: Array<{ key: string; reason: ProviderSessionReleaseReason }> = []
    const native: string[] = []
    const lost: ProviderBackgroundLostRecord[] = []
    // The production window is two minutes; asking for it here keeps the check on the real policy.
    const adapter = createCodexAdapter(undefined, isolated.home, {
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
      // One thread, whatever number of load callbacks the process reports it through.
      expect([...new Set(native)]).toEqual([first.nativeSessionId])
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
    const isolated = liveHome()
    useCodexHome(isolated.codexHome)
    const cwd = workspace()
    const adapter = createCodexAdapter(undefined, isolated.home)
    cleanup.push(async () => { await adapter.dispose?.() })
    const missing = '00000000-0000-4000-8000-000000000000'
    const result = await turn(adapter, {
      runId: 'live-missing', cwd, resume: missing, prompt: 'Reply with exactly LIVE_MISSING.'
    })
    // The run must fail, and its words must classify as a resume failure: after the settlement seam
    // that is exactly the detail the host decides the fallback from.
    expect(result.failure).toBeInstanceOf(Error)
    expect(result.failure?.message).not.toBe(INPUT_NOT_ATTEMPTED_REASON)
    // Rewording cannot decide anything: the words alone must not fall back.
    expect(decideResumeFallback({
      providerId: 'codex', resumeSessionId: missing, alreadyFallback: false, detail: result.failure?.message
    }).fallback).toBe(false)
    // The settlement boundary turns those words into the fixed code, and that code does.
    expect(decideResumeFallback({
      providerId: 'codex', resumeSessionId: missing, alreadyFallback: false,
      detail: withResumeFailureCode('codex', result.failure?.message ?? '')
    }).fallback).toBe(true)
    await adapter.dispose?.()
  }, 5 * 60_000)

  // C4 against the real CLI: the session file is gone, so continuing is refused; a new session gets
  // the conversation handed over and still answers about the earlier turn.
  it('opens a new session with the handoff when the session file is gone', async () => {
    const { createCodexAdapter } = await import('./codex')
    const isolated = liveHome()
    useCodexHome(isolated.codexHome)
    const cwd = workspace()
    const first = createCodexAdapter(undefined, isolated.home)
    cleanup.push(async () => { await first.dispose?.() })
    const one = await turn(first, { runId: 'live-c4-1', cwd, prompt: 'Reply with exactly LIVE_ONE and nothing else.' })
    expect(one.text).toContain('LIVE_ONE')
    const nativeSessionId = one.nativeSessionId
    expect(nativeSessionId).toBeTruthy()
    // A released process is what the release window leaves behind; the file is what is missing.
    await first.dispose?.()
    expect(removeSessionFiles(isolated.codexHome, nativeSessionId!)).toBeGreaterThan(0)

    const second = createCodexAdapter(undefined, isolated.home)
    cleanup.push(async () => { await second.dispose?.() })
    const lost = await turn(second, {
      runId: 'live-c4-2', cwd, resume: nativeSessionId, prompt: 'Reply with exactly LIVE_SECOND and nothing else.'
    })
    expect(lost.failure).toBeInstanceOf(Error)
    expect(lost.failure?.message).not.toBe(INPUT_NOT_ATTEMPTED_REASON)
    // The file is gone, so the retry must happen: the code comes from the same boundary the host uses.
    expect(decideResumeFallback({
      providerId: 'codex', resumeSessionId: nativeSessionId!, alreadyFallback: false,
      detail: withResumeFailureCode('codex', lost.failure?.message ?? '')
    }).fallback).toBe(true)

    // The retry the host makes: no resume, the conversation handed over once.
    const handoff = '用户: Reply with exactly LIVE_ONE and nothing else.\n助手: LIVE_ONE'
    const reopened = await turn(second, {
      runId: 'live-c4-3', cwd,
      prompt: 'Which token did you reply with in your first message? Reply with only that token.',
      historicalContext: { text: handoff, contentHash: createHash('sha256').update(handoff).digest('hex') }
    })
    expect(reopened.failure).toBeUndefined()
    expect(reopened.text).toContain('LIVE_ONE')
    expect(reopened.nativeSessionId).not.toBe(nativeSessionId)
  }, 8 * 60_000)
})