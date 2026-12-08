import 'reflect-metadata'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ConversationStore } from '../main/conversation-store'
import { RunRegistry } from '../main/run-registry'
import { attachDaemonOrchestrationAuthority } from './orchestration-authority'

it('D2: sync local submit preserves restart queue mode', async () => {
  const userDataDir = mkdtempSync(join(tmpdir(), 'scry-restart-submit-'))
  const conversationStore = new ConversationStore(userDataDir)
  const authority = await attachDaemonOrchestrationAuthority({
    userDataDir,
    env: {},
    conversationStore: () => conversationStore,
    runs: new RunRegistry(),
    requestRunStop: () => false,
    log: () => undefined
  })
  try {
    authority.hooks.submitSync({
      grantScope: 'local',
      scopedIntentId: 'restart-message-1',
      claimMode: 'queued',
      detail: JSON.stringify({ cwd: '/tmp/repo', providerId: 'codex', prompt: 'after restart' })
    })
    const submitted = authority.sink.listEvents().find((event) => event.type === 'run.intent_recorded')
    expect(submitted?.payload).toMatchObject({ claimMode: 'queued' })
  } finally {
    await authority.close()
    rmSync(userDataDir, { recursive: true, force: true })
  }
})
