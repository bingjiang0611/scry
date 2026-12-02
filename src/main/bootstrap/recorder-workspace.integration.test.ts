import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { handleRecorderHook } from '../../core/turn-recorder/recorder'
import { listRecords } from '../../shared/recorder/records'
import { archiveTraceTurn } from './archive'
import { configureStorage } from '../storage-paths'
import { traceArchiveTurnDir } from '../transcript-archive-paths'

// The App must stay a plain Provider host: an already-`scry init`ed workspace produces
// ordinary recorder turns, the commit callback still fires once, and the launch source
// stays local. Nothing here may write to a real home, a real workspace, or the daemon.

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

async function tempDir(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix))
  roots.push(root)
  return root
}

async function initedWorkspace(): Promise<{ root: string; capture: string; env: NodeJS.ProcessEnv }> {
  const root = await tempDir('scry-w23-inited-')
  await writeFile(join(root, 'commit-hook.sh'), `#!/bin/sh\ncat >> ${JSON.stringify(join(root, 'commit-hook.jsonl'))}\n`, { mode: 0o700 })
  await chmod(join(root, 'commit-hook.sh'), 0o700)
  await writeFile(join(root, 'scry.config.json'), JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    workspaceId: 'w23',
    dataDir: '.scry',
    repositories: { mode: 'workspace-only' },
    commitHook: { entry: 'commit-hook.sh', files: ['commit-hook.sh'] },
    capture: { prompt: true, assistant: true, toolOutput: 'summary', diff: false, hooks: true }
  }))
  const grants = await tempDir('scry-w23-grants-')
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    SCRY_GRANT_DIR: grants,
    SCRY_LAUNCH_CLIENT: 'scry-app'
  }
  delete env.SCRY_RECORDER_COMMIT_HOOK
  return { root, capture: join(root, 'commit-hook.jsonl'), env }
}

interface ProviderTurn {
  provider: 'claude' | 'codex' | 'qoder' | 'opencode' | 'pi'
  start: string
  end: string
  startPayload: Record<string, unknown>
  endPayload: Record<string, unknown>
}

// Event names and payload shapes follow what each Provider's own hook integration sends.
const providerTurns = (): ProviderTurn[] => {
  const startedAt = new Date(Date.now() - 1_000).toISOString()
  const timestamp = new Date().toISOString()
  const turn = (provider: string): ProviderTurn => {
    const session_id = `${provider}-session`
    const base = { session_id, prompt: 'record this turn', timestamp: startedAt }
    if (provider === 'qoder') {
      return {
        provider: 'qoder',
        start: 'UserPromptSubmit',
        end: 'Stop',
        startPayload: { ...base, prompt_id: `${session_id}-turn`, request_set_id: `${session_id}-set` },
        endPayload: { session_id, timestamp, prompt_id: `${session_id}-turn`, parent_request_set_id: `${session_id}-set` }
      }
    }
    if (provider === 'opencode') {
      return {
        provider: 'opencode',
        start: 'chat.message',
        end: 'session.idle',
        startPayload: base,
        endPayload: { session_id, timestamp, messageID: `${session_id}-message` }
      }
    }
    return {
      provider: provider as ProviderTurn['provider'],
      start: 'UserPromptSubmit',
      end: 'Stop',
      startPayload: base,
      endPayload: { session_id, timestamp }
    }
  }
  return ['claude', 'codex', 'qoder', 'opencode', 'pi'].map(turn)
}

describe('App-launched turns in an already-inited workspace', () => {
  it('records one ordinary turn per provider and keeps the launch source local', async () => {
    const { root, capture, env } = await initedWorkspace()
    for (const turn of providerTurns()) {
      const started = await handleRecorderHook({ provider: turn.provider, event: turn.start, workspace: root, payload: turn.startPayload, env })
      expect(started.status).not.toBe('ignored')
      await handleRecorderHook({ provider: turn.provider, event: turn.end, workspace: root, payload: turn.endPayload, env })
    }

    const records = await listRecords(join(root, '.scry'))
    expect(records).toHaveLength(5)
    for (const record of records) {
      expect(record.status).toBe('completed')
      expect(JSON.stringify(record)).not.toContain('managed')
    }

    const clients = await readdir(join(root, '.scry', 'local', 'launch-client'))
    expect(clients).toHaveLength(5)
    for (const name of clients) {
      const marker = JSON.parse(await readFile(join(root, '.scry', 'local', 'launch-client', name), 'utf8'))
      expect(marker).toMatchObject({ schemaVersion: 1, client: 'scry-app' })
    }

    const [first] = await readdir(join(root, '.scry', 'records'))
    expect(await readFile(join(root, '.scry', 'records', first!), 'utf8')).not.toContain('scry-app')
    const delivered = (await readFile(capture, 'utf8')).trim().split('\n')
    expect(delivered).toHaveLength(5)
    for (const line of delivered) expect(line).not.toContain('scry-app')
  })

  it('delivers the commit callback once even when the Provider repeats Stop', async () => {
    const { root, capture, env } = await initedWorkspace()
    const claude = providerTurns()[0]!
    await handleRecorderHook({ provider: 'claude', event: claude.start, workspace: root, payload: claude.startPayload, env })
    await handleRecorderHook({ provider: 'claude', event: claude.end, workspace: root, payload: claude.endPayload, env })
    await handleRecorderHook({ provider: 'claude', event: claude.end, workspace: root, payload: claude.endPayload, env })

    expect(await listRecords(join(root, '.scry'))).toHaveLength(1)
    const delivered = (await readFile(capture, 'utf8')).trim().split('\n')
    expect(delivered).toHaveLength(1)
    expect(JSON.parse(delivered[0]!)).toMatchObject({ event: 'record-committed', sequence: 1 })
  })

  it('archives the same App turn whether or not the workspace has recorder config', async () => {
    const plain = await tempDir('scry-w23-plain-')
    const { root: inited } = await initedWorkspace()
    const turns: unknown[] = []
    for (const workspace of [plain, inited]) {
      const userData = await tempDir('scry-w23-userdata-')
      configureStorage({ userDataDir: userData })
      await writeFile(join(workspace, 'keep.txt'), 'x')
      await archiveTraceTurn({
        agentProfileId: null,
        providerId: 'claude',
        runtimeProvider: 'claude_sdk',
        cwd: workspace,
        sessionId: 'w23-session',
        runId: 'w23-run',
        userText: 'record this turn',
        items: [{ type: 'status', level: 'info', text: 'ok' } as never],
        done: true,
        status: 'completed'
      })
      const dir = traceArchiveTurnDir(userData, workspace, 'w23-session', 'claude')
      const files = (await readdir(dir)).filter((name) => name.endsWith('.json'))
      expect(files).toHaveLength(1)
      const stored = JSON.parse(await readFile(join(dir, files[0]!), 'utf8')) as Record<string, unknown>
      turns.push({ userText: stored.userText, status: stored.status, done: stored.done, items: stored.items })
    }
    expect(turns[0]).toEqual(turns[1])
    expect(await readdir(join(inited, '.scry', 'records')).catch(() => [])).toEqual([])
  })
})