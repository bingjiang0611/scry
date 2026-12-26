import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import type { ScheduleRun } from '../shared/fleet'
import type { FleetStore } from './fleet-store'
import type { FleetSession, FleetSessionRunState } from './fleet-session'
import { createFleetLaunchController } from './fleet-runtime-launch'

const databases: Database.Database[] = []
afterEach(() => {
  for (const db of databases.splice(0)) db.close()
})

function launchRun(): ScheduleRun {
  return {
    id: 'run-1',
    scheduleId: 'sched-1',
    trigger: 'scheduled',
    status: 'running',
    scheduledFor: 1_000,
    queuedFromRunId: null,
    dependencyRunId: null,
    createdAt: 1_000,
    startedAt: 1_000,
    endedAt: null,
    machineId: 'mac1',
    machineReason: null,
    sessionKey: 'sess-1',
    runId: 'exec-1',
    model: null,
    stopReason: null,
    error: null,
    clientRequestId: null,
    origin: { kind: 'schedule', scheduleId: 'sched-1', runId: 'run-1' }
  }
}

function sessionState(lifecycle: string, stopState: string | null = null): FleetSessionRunState {
  return {
    runId: 'exec-1',
    sessionKey: 'sess-1',
    lifecycle,
    stopState,
    active: !['settled', 'failed', 'cancelled', 'interrupted', 'rolled_back'].includes(lifecycle),
    provider: 'claude',
    profile: null,
    cwd: '/work',
    permissionMode: 'default',
    settledAt: lifecycle === 'settled' ? 1_000 : null
  }
}

function controllerFor(state: FleetSessionRunState | undefined) {
  const db = new Database(':memory:')
  databases.push(db)
  const session = {
    stopRun: () => ({ status: 'accepted', sessionKey: 'sess-1', runId: 'exec-1', scope: 'run', stoppedAt: 1_000 }),
    runState: () => state
  } as unknown as FleetSession
  const store = {
    getScheduleRecord: () => ({ permission: { permissionCeiling: 'default' } })
  } as unknown as FleetStore
  return createFleetLaunchController({
    localId: 'mac1',
    db,
    clock: () => 1_000,
    store,
    session,
    localProbes: { observe: async () => ({ workspaces: [] }) } as never,
    authorizeWorkspace: (path) => path,
    groupId: 'local',
    callPeer: async () => {
      throw new Error('unused peer call')
    }
  })
}

describe('fleet runtime launch stop outcome', () => {
  it.each([
    ['cancelled', 'stopped'],
    ['interrupted', 'stopped'],
    ['settled', 'not_running'],
    ['failed', 'not_running'],
    ['rolled_back', 'not_running']
  ] as const)('maps terminal lifecycle %s to %s', async (lifecycle, status) => {
    const result = await controllerFor(sessionState(lifecycle, 'requested')).stop(launchRun(), { reason: 'user stop' })
    expect(result.status).toBe(status)
    if (status === 'not_running') expect(result.reason).toBe(`execution_${lifecycle}`)
  })

  it('reports accepted for a non-terminal execution with stop requested', async () => {
    const result = await controllerFor(sessionState('dispatched', 'requested')).stop(launchRun(), { reason: 'user stop' })
    expect(result).toMatchObject({
      status: 'accepted',
      reason: 'stop_requested',
      sessionKey: 'sess-1',
      executionRunId: 'exec-1'
    })
  })

  it('reports unknown when the execution state is missing', async () => {
    const result = await controllerFor(undefined).stop(launchRun(), { reason: 'user stop' })
    expect(result).toMatchObject({ status: 'unknown', reason: 'execution_not_found', executionRunId: 'exec-1' })
  })
})
