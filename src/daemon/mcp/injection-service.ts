import { createHistoryGroup, createHistorySnapshotStore } from './groups/history'
import { createDingTalkGroup, DINGTALK_GROUP } from './groups/dingtalk'
import { readDingTalkConfig } from '../../main/dingtalk/config'
import { conversationAttentionKey } from '../../shared/session-attention'
import { ARTIFACT_GROUP, createArtifactGroup } from './groups/artifacts'
import { publishForCaller } from './artifact-publisher'
import type { HistoryReaderItem, LiveHistory } from '../../main/conversation-history-reader'
import { createHistorySnapshotRouter } from './history-snapshots'
import { createFleetToolGroup, FLEET_GROUP_ID, type FleetPortForCaller, type ScheduleNotifyFromRun } from './groups/fleet'

export type { FleetPortForCaller, ScheduleNotifyFromRun, ScheduleNotifySummary } from './groups/fleet'
import { createSessionCredentialRegistry } from './session-credential-registry'
import { createToolGroupRegistry } from './tool-group'
import type { AgentCallerIdentity } from '../../shared/session-messaging'
import { resolveAgentCaller, resolveRunAgentCaller } from './agent-caller'
import { startSessionInjectionHost } from './session-injection-host'
import type { OrchestrationInjection } from '../../main/providers/orchestration-injection'
import type { OrchestratorReadView } from '../../host-runtime/orchestration/orchestrator-handlers'
import type { NativeSessionIdentity } from '../../host-runtime/orchestration/native-session-lookup'
import type { ProviderId } from '../../shared/provider'
import type { ToolGroupId } from '../../shared/session-messaging'
import type { SessionInjectionHost } from './session-injection-host'
import {
  registerSessionMessagingGroups,
  SESSION_MESSAGING_GROUPS,
  type SessionMessagingAuthority
} from './session-messaging-wiring'

/**
 * The daemon's one orchestration endpoint (design §1.1). The daemon starts it once, Providers
 * ask it for the injection of the session that is starting a run, and every release path comes
 * back here so the credential and the 0600 file go away with the Provider session.
 *
 * The endpoint is best effort: if it cannot start, `ensure` answers undefined and the run
 * proceeds without tools instead of failing.
 */

export interface InjectionScope {
  sessionKey: string
  providerSessionKey: string
  providerId: ProviderId
  /**
   * The Provider's own identity for this session. Attribution needs it because the projection
   * files a fresh run under the App run id and a resumed one under a native digest, so the App
   * cannot name the row itself.
   */
  identity?: NativeSessionIdentity
  /**
   * Projection keys the App can name itself: the bare conversation id for a managed conversation,
   * the App run id for a fresh run. Attribution tries these before the identity lookup.
   */
  projectionKeys?: readonly string[]
  /** Groups this Provider session may use; the registry decides the endpoint's authorization. */
  groups?: readonly ToolGroupId[]
  liveHistory?: LiveHistory & { runId: string }
  history?: { runId: string; snapshotId: string; items: HistoryReaderItem[] }
}

/**
 * Fleet tools are an external seam: the daemon composition supplies how a freshly resolved
 * caller reaches the fleet port, and how a scheduled run reaches its trusted notification sink.
 * Without this wiring the fleet group is neither registered nor granted.
 */
export interface DaemonFleetWiring {
  /** Resolves the endpoint's resolved caller to its caller-scoped fleet port. */
  fleetPortForCaller?: FleetPortForCaller
  /** Trusted scheduled-run notification sink used by scry_schedule_notify. */
  notifyFromRun?: ScheduleNotifyFromRun
}

export interface DaemonInjectionService {
  ensure(scope: InjectionScope): Promise<OrchestrationInjection | undefined>
  /**
   * Moves a held session onto the name its Provider chose, keeping the same credential. Without
   * this a first turn stays keyed on the App run id, so the next turn would compute a different
   * scope, open a second app-server and collide with the thread's writer lock.
   */
  adopt(
    from: Pick<InjectionScope, 'sessionKey' | 'providerSessionKey'>,
    to: Pick<InjectionScope, 'sessionKey' | 'providerSessionKey' | 'identity'>
  ): number
  releaseProviderSession(providerSessionKey: string): Promise<number>
  releaseSession(sessionKey: string): Promise<number>
  /** Resolves a live run's trusted agent identity for the scheduled-run notification sink. */
  resolveFleetCaller?(runId: string): AgentCallerIdentity | undefined
  shutdown(): Promise<void>
  isAvailable(): boolean
}

/** Long enough for the daemon's own startup, short enough not to stall a Provider start. */
const AUTHORITY_WAIT_MS = 2_000
const AUTHORITY_WAIT_STEP_MS = 10

export async function startDaemonInjectionService(input: {
  userDataDir?: string
  /** Attribution reads the orchestrator's view; absent means no run is provable, so the endpoint refuses. */
  view?: () => OrchestratorReadView | undefined
  /**
   * The daemon's orchestration authority. It is the only thing that can answer the session group:
   * reads need its database, waits need its commit counter and sends need its sink.
   */
  authority?: () => SessionMessagingAuthority | undefined
  log?: (line: string) => void
  /** Test seam: share the registry so a release can be asserted against the same credentials. */
  credentials?: ReturnType<typeof createSessionCredentialRegistry>
  /** How long an injection waits for the authority before falling back to history only. */
  authorityWaitMs?: number
  /** Fleet port and scheduled-notification wiring; absent keeps today's tool set. */
  fleet?: DaemonFleetWiring
}): Promise<DaemonInjectionService> {
  const log = input.log ?? ((line: string) => { process.stdout.write(`${line}\n`) })
  const viewOf = (): OrchestratorReadView | undefined => (input.view ? input.view() : input.authority?.()?.sink.readView())
  const credentials = input.credentials ?? createSessionCredentialRegistry({})
  const groups = createToolGroupRegistry()
  const snapshots = createHistorySnapshotStore()
  groups.register(createHistoryGroup(snapshots))
  const userDataDir = input.userDataDir
  if (userDataDir) {
    groups.register(createArtifactGroup((caller, artifact) =>
      publishForCaller(userDataDir, input.authority?.(), caller, artifact)))
    groups.register(createDingTalkGroup(userDataDir))
  }
  const fleet = input.fleet
  const fleetWired = Boolean(fleet?.fleetPortForCaller || fleet?.notifyFromRun)
  if (fleet && fleetWired) {
    groups.register(createFleetToolGroup({
      ...(fleet.fleetPortForCaller ? { fleetPortForCaller: fleet.fleetPortForCaller } : {}),
      ...(fleet.notifyFromRun ? { notifyFromRun: fleet.notifyFromRun } : {})
    }))
  }
  const histories = createHistorySnapshotRouter(snapshots, log)
  const host: SessionInjectionHost = await startSessionInjectionHost({
    credentials,
    groups,
    resolveCaller: ({ credential }) => {
      const view = viewOf()
      if (!view) return { ok: false, code: 'no_active_run' }
      const resolution = resolveAgentCaller({ credential, registry: credentials, view })
      if (!resolution.ok) return resolution
      // The endpoint's own identity type also carries the Provider, so the server can filter
      // groups by it without trusting anything the caller sent.
      const peeked = credentials.peek(credential)
      if (!peeked) return { ok: false, code: 'unknown_credential' }
      // The one place a tool call is attributed to a run. Identifiers only: the credential is a
      // bearer secret and never reaches the log.
      log(`daemon.mcp-call run=${resolution.caller.runId} session=${resolution.caller.sessionKey} provider=${peeked.record.providerId}`)
      return {
        ok: true,
        caller: { ...resolution.caller, providerId: peeked.record.providerId, appSessionKey: peeked.record.sessionKey },
        groups: resolution.groups
      }
    },
    onLimitHit: ({ kind, reason, runId, group }) => {
      // Counts and failure codes only: the credential never reaches this path.
      log(`daemon.mcp-limit kind=${kind}${reason ? ` reason=${reason}` : ''}${group ? ` group=${group}` : ''}${runId ? ` run=${runId}` : ''}`)
    }
  })
  log(`daemon.mcp-endpoint ${host.isAvailable() ? 'ready' : 'unavailable'}`)
  // The authority appears after the endpoint starts, so the first session that asks registers the
  // session group; until then a Provider simply gets the history tools it always had.
  let sessionGroupsReady = false
  const waitMs = input.authorityWaitMs ?? AUTHORITY_WAIT_MS
  /**
   * A Provider fixes its tool set when its thread starts, so a session issued before the authority
   * exists would lack the session group for its whole life. Wait for it, with a ceiling: past that
   * the session gets history only and the next session tries again.
   */
  const waitForSessionGroups = async (
    authority: NonNullable<typeof input.authority>
  ): Promise<readonly string[]> => {
    const startedAt = Date.now()
    for (;;) {
      if (registerSessionMessagingGroups(groups, authority, fleet?.fleetPortForCaller)) {
        sessionGroupsReady = true
        return SESSION_MESSAGING_GROUPS
      }
      const left = waitMs - (Date.now() - startedAt)
      if (left <= 0) break
      await new Promise((resolve) => setTimeout(resolve, Math.min(AUTHORITY_WAIT_STEP_MS, left)))
    }
    // One line, identifiers only: the session keeps running with the tools it was issued.
    log('daemon.mcp-session-groups deferred reason=authority_not_ready')
    return []
  }
  // Registration throws on a second attempt, so every concurrent session shares one wait.
  let sessionGroupsWait: Promise<readonly string[]> | undefined
  const sessionGroups = (): Promise<readonly string[]> => {
    if (sessionGroupsReady) return Promise.resolve(SESSION_MESSAGING_GROUPS)
    const authority = input.authority
    if (!authority) return Promise.resolve([])
    sessionGroupsWait ??= waitForSessionGroups(authority).finally(() => {
      if (!sessionGroupsReady) sessionGroupsWait = undefined
    })
    return sessionGroupsWait
  }
  const service: DaemonInjectionService = {
    ensure: async (scope) => {
      const live = scope.liveHistory
      if (live && !live.signal.aborted) {
        histories.release(scope.providerSessionKey)
        const { runId, source, snapshotId } = live
        const entry = { source, snapshotId }
        snapshots.keep(runId, entry)
        live.signal.addEventListener('abort', () => {
          if (snapshots.get(runId) === entry) snapshots.drop(runId)
        }, { once: true })
      } else {
        histories.keep(scope.providerSessionKey, scope.history)
      }
      const managed = scope.projectionKeys?.some(key => scope.sessionKey === conversationAttentionKey(key))
      const dingTalkEnabled = userDataDir
        ? await readDingTalkConfig(userDataDir).then(config => config.agentRead).catch(() => false)
        : false
      // Session and capabilities groups are registered lazily; an explicit grant list must still
      // trigger that registration or the granted tools would not exist on the endpoint.
      const needsSessionGroups =
        !scope.groups || scope.groups.includes('session') || scope.groups.includes('capabilities')
      const sessionGrant = needsSessionGroups ? await sessionGroups() : []
      const defaults = scope.groups ?? [
        'history.read',
        ...sessionGrant,
        ...(fleetWired ? [FLEET_GROUP_ID] : []),
        ...(dingTalkEnabled ? [DINGTALK_GROUP] : [])
      ]
      return host.ensure({
        sessionKey: scope.sessionKey,
        providerSessionKey: scope.providerSessionKey,
        providerId: scope.providerId,
        ...(scope.identity ? { identity: scope.identity } : {}),
        ...(scope.projectionKeys ? { projectionKeys: scope.projectionKeys } : {}),
        groups: !scope.groups && userDataDir && managed && sessionGroupsReady ? [...defaults, ARTIFACT_GROUP] : defaults
      })
    },
    adopt: (from, to) => {
      histories.adopt(from.providerSessionKey, to.providerSessionKey)
      return host.adopt(from, to)
    },
    releaseProviderSession: async (providerSessionKey) => {
      histories.release(providerSessionKey)
      const revoked = await host.releaseProviderSession(providerSessionKey)
      if (revoked > 0) {
        const parts = providerSessionKey.split('\0')
        const ids = parts.length >= 4 && parts[0] && parts[parts.length - 1]
          ? ` provider=${parts[0]} session=${parts[parts.length - 1]}`
          : ''
        log(`daemon.mcp-revoke scope=provider${ids} revoked=${revoked}`)
      }
      return revoked
    },
    releaseSession: async (sessionKey) => {
      const revoked = await host.releaseSession(sessionKey)
      if (revoked > 0) {
        const parts = sessionKey.split('\0')
        const ids = parts.length >= 2 && parts[0] && parts[parts.length - 1]
          ? ` provider=${parts[0]} session=${parts[parts.length - 1]}`
          : parts.length === 1 && sessionKey
            ? ` session=${sessionKey}`
            : ''
        log(`daemon.mcp-revoke scope=session${ids} revoked=${revoked}`)
      }
      return revoked
    },
    resolveFleetCaller: (runId) => {
      const view = viewOf()
      if (!view) return undefined
      try {
        return resolveRunAgentCaller({ runId, registry: credentials, view })
      } catch {
        return undefined
      }
    },
    shutdown: async () => { if (current === service) current = undefined; await host.shutdown() },
    isAvailable: () => host.isAvailable()
  }
  current = service
  return service
}

/** W32-B: the daemon's single call site. Kept here so the daemon entry grows by one line. */
export function createDaemonInjection(
  authority: () => SessionMessagingAuthority | undefined,
  userDataDir: string,
  log?: (line: string) => void,
  fleet?: DaemonFleetWiring
): Promise<DaemonInjectionService> {
  return startDaemonInjectionService({ authority, userDataDir, ...(log ? { log } : {}), ...(fleet ? { fleet } : {}) })
}

/** The daemon runs one endpoint; this is how a run finds it without threading a dependency
 * through every bootstrap layer. Absent (tests, App without a daemon) means no tools. */
let current: DaemonInjectionService | undefined

export function setDaemonInjectionService(service: DaemonInjectionService | undefined): void {
  current = service
}

export async function orchestrationFor(scope: InjectionScope): Promise<OrchestrationInjection | undefined> {
  return current?.ensure(scope)
}

export function adoptProviderSessionInjection(
  from: Pick<InjectionScope, 'sessionKey' | 'providerSessionKey'>,
  to: Pick<InjectionScope, 'sessionKey' | 'providerSessionKey' | 'identity'>
): number {
  return current ? current.adopt(from, to) : 0
}

export async function releaseProviderSessionInjection(providerSessionKey: string): Promise<number> {
  return current ? current.releaseProviderSession(providerSessionKey) : 0
}

export async function releaseSessionInjection(sessionKey: string): Promise<number> {
  return current ? current.releaseSession(sessionKey) : 0
}
