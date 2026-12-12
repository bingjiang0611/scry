import { afterEach, describe, expect, it } from 'vitest'
import { startDaemonInjectionService, type DaemonInjectionService, type InjectionScope } from './injection-service'
import type { OrchestratorReadView } from '../../host-runtime/orchestration/orchestrator-handlers'
import type { RunProjectionRow, SessionProjectionRow } from '../../host-runtime/orchestration/types'
import type { ProviderId } from '../../shared/provider'

/**
 * The daemon entry, driven the way a Provider drives it: start the endpoint, hand one Provider
 * session its injection, then call the endpoint with that credential. The server side must name
 * the run it attributed the call to, because that line is the only place the App-facing run id
 * of a Provider's tool call can be checked after the fact.
 */

const APP_RUN = 'remote-run-second'

const session: SessionProjectionRow = {
  sessionKey: 'native:ab12',
  conversationId: null,
  provider: 'codex',
  profile: null,
  cwd: '/work/repo',
  title: null,
  ts: 1,
  pinnedAt: null,
  archivedAt: null,
  lastRunId: 'projection-run-2',
  lastRunOutcome: null,
  activeRunId: 'projection-run-2',
  pendingQuestions: 0,
  legacy: false,
  revSeq: 1,
  catalog: null,
  parentSessionKey: null,
  rootSessionKey: null,
  lineage: null,
  createdBy: null
}

const run: RunProjectionRow = {
  runId: 'projection-run-2',
  sessionKey: 'native:ab12',
  ownerActor: 'local',
  scope: 'local',
  origin: 'local',
  provider: 'codex',
  profile: null,
  cwd: '/work/repo',
  promptPreview: 'second turn',
  lifecycle: 'dispatched',
  stopState: null,
  outputSeq: null,
  intentSeq: 2,
  body: null,
  settledAt: null,
  recoveredAt: null,
  outcome: null,
  revSeq: 1,
  parentRunId: null,
  appRunId: APP_RUN
}

function view(): OrchestratorReadView {
  return {
    isActorAuthorized: () => true,
    getReceipt: () => undefined,
    getRun: (runId) => (runId === run.runId ? run : undefined),
    // The endpoint's own session key is the attention key; the projection filed the row under a
    // native digest, so only the identity lookup reaches it.
    getSession: () => undefined,
    getNativeSession: ({ sessionId }) => (sessionId === 'thread-7' ? session : undefined),
    getInteraction: () => undefined,
    listNonTerminalChildRuns: () => [],
    listNonTerminalChildRunsBySession: () => [],
    hasActiveRunForSession: () => false,
    activeRunCount: () => 1,
    maxActiveRuns: () => 4,
    isProviderAuthenticating: () => false,
    getLimitCount: () => 0
  }
}

const scope: InjectionScope = {
  sessionKey: 'codex\u0000\u0000/work/repo\u0000thread-7',
  providerSessionKey: 'psession:one',
  providerId: 'codex' as ProviderId,
  identity: { sessionId: 'thread-7', provider: 'codex', profile: null, cwd: '/work/repo' }
}

const services: DaemonInjectionService[] = []

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.shutdown()))
})

async function started(log: string[]): Promise<{ service: DaemonInjectionService; url: string; credential: string }> {
  const service = await startDaemonInjectionService({ view: () => view(), log: (line) => log.push(line) })
  services.push(service)
  const injection = await service.ensure(scope)
  if (!injection) throw new Error('the endpoint did not start')
  return { service, url: injection.url, credential: injection.credential }
}

const post = (url: string, credential: string, body: unknown): Promise<Response> =>
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify(body)
  })

describe('the daemon endpoint attributes a call to the run that is live now', () => {
  it('records the App-facing run id, never the credential', async () => {
    const log: string[] = []
    const { url, credential } = await started(log)

    const response = await post(url, credential, { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(response.status).toBe(200)

    const calls = log.filter((line) => line.startsWith('daemon.mcp-call '))
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain(`run=${APP_RUN}`)
    expect(calls[0]).not.toContain(credential)
    expect(log.join('\n')).not.toContain(credential)
  })

  it('stays silent about a call the endpoint refused', async () => {
    const log: string[] = []
    const { url } = await started(log)

    const response = await post(url, 'f'.repeat(64), { jsonrpc: '2.0', id: 1, method: 'tools/list' })
    expect(response.status).toBe(401)
    expect(log.filter((line) => line.startsWith('daemon.mcp-call '))).toEqual([])
  })
})
