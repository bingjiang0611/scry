import type { ProviderOperationGate } from '../main/provider-operation-gate'
import type { RemoteHostService, RemoteHostServiceDependencies } from '../main/remote/remote-host-service'
import type { LocalChannel } from './local-channel'
import type { LocalEnrollSocket } from './local-enrollment'
import type { DaemonOrchestrationAuthority } from './orchestration-authority'
import type { DaemonTerminalServiceDeps } from './terminal-service'
import type { HostAdminStore } from './host-admin-store'
import type { HostAdminSocket } from './host-admin-socket'
import type { FleetHostRuntimeFactory } from './fleet-host'
import type { FleetPushService } from './fleet-push'
import type { FleetTransport } from './fleet-transport'

export interface DaemonHostProcessOptions {
  userDataDir: string
  daemonStateDirectory: string
  appPath: string
  resourcesPath: string
  appVersion: string
  isPackaged: boolean
  gatewayLabel?: string
  // Stable machine identity for fleet RPC. Defaults to the host id when omitted.
  fleetMachineId?: string
  createOutputStore?: RemoteHostServiceDependencies['createOutputStore']
  log?: (line: string) => void
  terminal?: Pick<DaemonTerminalServiceDeps, 'pty' | 'inlineRecording' | 'environment' | 'reclaimAfterMs' | 'checkEveryMs'>
  orchestrationBeforeCommitHook?: () => void
  /** Tests: pause deferred legacy backfill until resolved to verify live/backfill interleaving. */
  orchestrationPauseBackfill?: Promise<void>
  providerDisposeTimeoutMs?: number
  executionTargetCallTimeoutMs?: number
  /** Fleet runtime initialized centrally with language-neutral host seams. */
  fleet?: FleetHostRuntimeFactory
}

export interface DaemonHostProcess {
  service: RemoteHostService
  channel: LocalChannel
  enrollSocket: LocalEnrollSocket
  adminSocket?: HostAdminSocket
  hostAdmin: HostAdminStore
  providerOperationGate: ProviderOperationGate
  orchestrationAuthority?: DaemonOrchestrationAuthority
  fleetPush: FleetPushService
  // Present when daemon fleet state opened; business layers attach their handler
  // with `fleet.handle(...)` and never touch keys, certs or connections.
  fleet?: FleetTransport
  dispose(): Promise<void>
}
