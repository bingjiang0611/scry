import 'reflect-metadata'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { EventSink } from '../host-runtime/orchestration/event-sink'
import { LOCAL_USER_ACTOR } from '../host-runtime/orchestration/types'
import { ConversationStore } from '../main/conversation-store'
import { RunRegistry } from '../main/run-registry'
import { attachDaemonOrchestrationAuthority, type DaemonOrchestrationAuthority } from './orchestration-authority'
import { createFleetSession, fleetFirstRunPermission } from './fleet-session'

const roots: string[] = []

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

function fixtureRoot(label: string): { root: string; userDataDir: string; workspace: string } {
  const root = mkdtempSync(join(tmpdir(), `scry-${label}-`))
  roots.push(root)
  const userDataDir = join(root, 'userData')
  const workspace = join(root, 'workspace')
  mkdirSync(userDataDir, { recursive: true })
  mkdirSync(join(workspace, '.codex'), { recursive: true, mode: 0o700 })
  writeFileSync(join(workspace, '.codex', 'config.toml'), '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v1"]\n')
  return { root, userDataDir, workspace: realpathSync(workspace) }
}

async function openAuthority(userDataDir: string): Promise<DaemonOrchestrationAuthority> {
  const conversationStore = new ConversationStore(userDataDir)
  return attachDaemonOrchestrationAuthority({
    userDataDir,
    env: {},
    conversationStore: () => conversationStore,
    runs: new RunRegistry(),
    requestRunStop: () => false,
    log: () => undefined,
    maintenanceIntervalMs: null
  })
}

function pendingRunStart(sink: EventSink, runId: string): string {
  const row = sink.handle.db
    .prepare("SELECT payload FROM orch_outbox WHERE kind='provider.run.start' AND run_id=?")
    .get(runId) as { payload: string } | undefined
  expect(row, `run ${runId} has a pending dispatch effect`).toBeDefined()
  return (JSON.parse(row!.payload) as { body: { inline: string } }).body.inline
}

it('commits Fleet trust with the run and rejects changed config after a replay and restart', async () => {
  const { userDataDir, workspace } = fixtureRoot('fleet-trust')
  let authority = await openAuthority(userDataDir)
  try {
    const { sink, prepareTrustGate } = authority
    const fleet = createFleetSession({
      sink, prepareTrustGate, machineId: 'mac-a', authorizeWorkspace: (cwd) => cwd,
      commit: { commitSeq: () => 1, waitForWake: async () => {} }
    })
    const request = {
      op: 'session.create', clientRequestId: 'receipt', machineId: 'mac-a',
      workspace: { kind: 'path', path: workspace }, model: { provider: 'codex', model: 'test' }, prompt: 'check'
    } as const
    const caller = {
      actor: LOCAL_USER_ACTOR, scope: 'local', permissionMode: 'default',
      origin: { kind: 'user', surface: 'desktop' }, workspaceCwd: workspace
    } as const
    sink.handle.db.exec(`CREATE TEMP TRIGGER fail_baseline BEFORE INSERT ON orch_meta
      WHEN NEW.key LIKE 'mcp-trust-baseline:%' BEGIN SELECT RAISE(ABORT, 'baseline unavailable'); END`)
    await expect(fleet.request(request, caller)).rejects.toThrow('baseline unavailable')
    expect(fleet.createReceipt(request.clientRequestId, caller).status).toBe('missing')
    expect(sink.listEvents().some((event) => event.type === 'run.intent_recorded')).toBe(false)
    sink.handle.db.exec('DROP TRIGGER fail_baseline')
    const { session } = await fleet.request(request, caller)
    const runId = session.activeRunId!
    const baseline = sink.getMeta(`mcp-trust-baseline:${runId}`)
    expect(JSON.parse(baseline!)).toMatchObject({ available: true, providerId: 'codex', cwd: workspace })
    expect(fleetFirstRunPermission(sink, sink.getRun(runId)!)).toBe('default')
    expect(() => fleetFirstRunPermission(sink, { ...sink.getRun(runId)!, ownerActor: 'system' })).toThrow('invalid_fleet_owner')
    writeFileSync(join(workspace, '.codex', 'config.toml'), '[mcp_servers.review]\ncommand = "/bin/echo"\nargs = ["v2"]\n')
    await fleet.request(request, caller)
    expect(sink.getMeta(`mcp-trust-baseline:${runId}`)).toBe(baseline)
    await authority.close()
    authority = await openAuthority(userDataDir)
    expect(authority.sink.getMeta(`mcp-trust-baseline:${runId}`)).toBe(baseline)
    expect(authority.hooks.beforeDispatch({
      runId, detail: pendingRunStart(authority.sink, runId), grantScope: 'local',
      isPeerAuthorized: () => true, authorizeWorkspace: (cwd) => cwd, isProviderAuthenticating: () => false
    })).toMatchObject({ ok: false, reason: 'trust_gate_rejected' })
  } finally {
    await authority.close()
  }
})
