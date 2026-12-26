import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BodyStore } from './body-store'
import type { EventSink } from './event-sink'
import { createRecorderEvidenceFinder } from './recorder-evidence'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function writeArchive(userDataDir: string, input: {
  appRunId: string
  provider: string
  cwd: string
  sessionId: string
  providerTurnId: string
  assistant?: { status: string; quality: string; text?: string }
}): void {
  const turnKey = `turn-${sha(`provider\0${input.providerTurnId}`)}`
  const cwdName = `cwd-${sha(input.cwd)}`
  const sidName = `sid-${sha(input.sessionId)}`
  const turnDir = join(userDataDir, 'trace-archive-turns-v1', input.provider, cwdName, sidName)
  mkdirSync(turnDir, { recursive: true })
  const turnEvidence = input.assistant
    ? {
        assistant: {
          status: input.assistant.status,
          quality: input.assistant.quality,
          ...(input.assistant.text !== undefined ? { value: { text: input.assistant.text } } : {})
        }
      }
    : undefined
  writeFileSync(join(turnDir, `${turnKey}.json`), JSON.stringify({
    version: 3,
    cwd: input.cwd,
    sessionId: input.sessionId,
    providerId: input.provider,
    turns: [{
      runId: input.appRunId,
      providerTurnId: input.providerTurnId,
      userText: 'prompt',
      items: [],
      done: true,
      completedAt: '2026-01-01T00:00:00.000Z',
      ts: 1,
      ...(turnEvidence ? { turnEvidence } : {})
    }]
  }))
  const metaDir = join(userDataDir, 'trace-archive-metadata-v1', input.provider, cwdName, sidName)
  mkdirSync(metaDir, { recursive: true })
  writeFileSync(join(metaDir, `${turnKey}.meta-v1.json`), JSON.stringify({
    file: `${turnKey}.json`,
    runId: input.appRunId,
    ts: 1
  }))
}

function sinkFor(userDataDir: string, run: { appRunId: string; provider: string; cwd: string }): EventSink {
  return {
    handle: { db: { open: true } },
    getRun: () => run,
    bodyStore: new BodyStore(join(userDataDir, 'orchestration'))
  } as unknown as EventSink
}

describe('recorder evidence finder', () => {
  it('finds a provider-turn-keyed archive by app run id and turns the exact assistant answer into a body', () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-recorder-evidence-'))
    dirs.push(userDataDir)
    const appRunId = 'app-run-1'
    const assistantText = 'Visible reply: ship it'
    writeArchive(userDataDir, {
      appRunId,
      provider: 'codex',
      cwd: '/work',
      sessionId: 'native-session-1',
      providerTurnId: `${appRunId}:provider-turn`,
      assistant: { status: 'available', quality: 'exact', text: assistantText }
    })
    const sink = sinkFor(userDataDir, { appRunId, provider: 'codex', cwd: '/work' })

    const evidence = createRecorderEvidenceFinder(userDataDir, sink)('canonical-run-1')
    expect(evidence).toMatchObject({ outcome: 'settled' })
    expect(evidence?.evidence.some((item) => item.startsWith('trace-archive:turn-'))).toBe(true)
    const content = JSON.parse(evidence!.contentRef!) as { storage: string; sha256: string; inline?: string }
    expect(content).toMatchObject({ storage: 'inline', sha256: sha(assistantText), inline: assistantText })
  })

  it('keeps the archive path when the assistant evidence is not exact', () => {
    const userDataDir = mkdtempSync(join(tmpdir(), 'scry-recorder-evidence-'))
    dirs.push(userDataDir)
    const appRunId = 'app-run-2'
    writeArchive(userDataDir, {
      appRunId,
      provider: 'codex',
      cwd: '/work',
      sessionId: 'native-session-2',
      providerTurnId: `${appRunId}:provider-turn`,
      assistant: { status: 'unavailable', quality: 'unavailable', text: 'hidden answer' }
    })
    const sink = sinkFor(userDataDir, { appRunId, provider: 'codex', cwd: '/work' })

    const evidence = createRecorderEvidenceFinder(userDataDir, sink)('canonical-run-2')
    expect(evidence?.contentRef).toMatch(/^trace-archive-turns-v1\//)
    expect(evidence?.contentRef).not.toContain('hidden answer')
  })
})
