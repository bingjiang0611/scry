import { createHistoryGroup, createHistorySnapshotStore } from './groups/history'
import { memoryHistoryReaderSource } from '../../main/conversation-history-reader'
import type { HistoryReaderItem } from '../../main/conversation-history-reader'
import { createSessionCredentialRegistry } from './session-credential-registry'
import { createToolGroupRegistry } from './tool-group'
import { resolveAgentCaller } from './agent-caller'
import { startSessionInjectionHost } from './session-injection-host'
import type { OrchestrationInjection } from '../../main/providers/orchestration-injection'
import type { OrchestratorReadView } from '../../host-runtime/orchestration/orchestrator-handlers'
import type { ProviderId } from '../../shared/provider'
import type { ToolGroupId } from '../../shared/session-messaging'
import type { SessionInjectionHost } from './session-injection-host'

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
  /** Groups this Provider session may use; the registry decides the endpoint's authorization. */
  groups?: readonly ToolGroupId[]
  /**
   * The frozen history this run may be asked about. Absent, oversized or unreadable means the
   * run keeps running and only its history tool reports that no snapshot exists.
   */
  history?: { runId: string; snapshotId: string; items: HistoryReaderItem[] }
}

export interface DaemonInjectionService {
  ensure(scope: InjectionScope): Promise<OrchestrationInjection | undefined>
  releaseProviderSession(providerSessionKey: string): Promise<number>
  releaseSession(sessionKey: string): Promise<number>
  shutdown(): Promise<void>
  isAvailable(): boolean
}

export async function startDaemonInjectionService(input: {
  /** Attribution reads the orchestrator's view; absent means no run is provable, so the endpoint refuses. */
  view: () => OrchestratorReadView | undefined
  log?: (line: string) => void
}): Promise<DaemonInjectionService> {
  const log = input.log ?? ((line: string) => { process.stdout.write(`${line}\n`) })
  const credentials = createSessionCredentialRegistry({})
  const groups = createToolGroupRegistry()
  const snapshots = createHistorySnapshotStore()
  groups.register(createHistoryGroup(snapshots))
  /** runIds each Provider session currently owns, so a release can drop them. */
  const runsBySession = new Map<string, Set<string>>()
  const keepHistory = (scope: InjectionScope): void => {
    const history = scope.history
    if (!history || history.items.length === 0) return
    try {
      snapshots.keep(history.runId, {
        snapshotId: history.snapshotId,
        source: memoryHistoryReaderSource(history.items)
      })
    } catch (error) {
      // Counts and identifiers only: entry text never reaches the log.
      log(`daemon.mcp-history unavailable run=${history.runId} ${error instanceof Error ? error.name : 'invalid'}`)
      return
    }
    const owned = runsBySession.get(scope.providerSessionKey) ?? new Set<string>()
    // A newer run in the same Provider session replaces the older snapshot.
    for (const previous of owned) snapshots.drop(previous)
    owned.clear()
    owned.add(history.runId)
    runsBySession.set(scope.providerSessionKey, owned)
  }
  const host: SessionInjectionHost = await startSessionInjectionHost({
    credentials,
    groups,
    resolveCaller: ({ credential }) => {
      const view = input.view()
      if (!view) return { ok: false, code: 'no_active_run' }
      const resolution = resolveAgentCaller({ credential, registry: credentials, view })
      if (!resolution.ok) return resolution
      // The endpoint's own identity type also carries the Provider, so the server can filter
      // groups by it without trusting anything the caller sent.
      const peeked = credentials.peek(credential)
      if (!peeked) return { ok: false, code: 'unknown_credential' }
      return {
        ok: true,
        caller: { ...resolution.caller, providerId: peeked.record.providerId },
        groups: resolution.groups
      }
    },
    onLimitHit: ({ kind, runId, group }) => {
      // Counts only: the credential never reaches this path.
      log(`daemon.mcp-limit kind=${kind}${group ? ` group=${group}` : ''}${runId ? ` run=${runId}` : ''}`)
    }
  })
  log(`daemon.mcp-endpoint ${host.isAvailable() ? 'ready' : 'unavailable'}`)
  const service: DaemonInjectionService = {
    ensure: async (scope) => {
      keepHistory(scope)
      return host.ensure({
        sessionKey: scope.sessionKey,
        providerSessionKey: scope.providerSessionKey,
        providerId: scope.providerId,
        groups: scope.groups ?? ['history.read']
      })
    },
    releaseProviderSession: async (providerSessionKey) => {
      for (const runId of runsBySession.get(providerSessionKey) ?? []) snapshots.drop(runId)
      runsBySession.delete(providerSessionKey)
      return host.releaseProviderSession(providerSessionKey)
    },
    releaseSession: async (sessionKey) => host.releaseSession(sessionKey),
    shutdown: async () => { if (current === service) current = undefined; await host.shutdown() },
    isAvailable: () => host.isAvailable()
  }
  current = service
  return service
}

/** W32-B: the daemon's single call site. Kept here so the daemon entry grows by one line. */
export function createDaemonInjection(view: () => OrchestratorReadView | undefined, log?: (line: string) => void): Promise<DaemonInjectionService> {
  return startDaemonInjectionService({ view, ...(log ? { log } : {}) })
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

export async function releaseProviderSessionInjection(providerSessionKey: string): Promise<number> {
  return current ? current.releaseProviderSession(providerSessionKey) : 0
}

export async function releaseSessionInjection(sessionKey: string): Promise<number> {
  return current ? current.releaseSession(sessionKey) : 0
}
