import type { AuthenticatedRemoteRoute } from '../main/remote/authenticated-remote-route'
import type { FleetNotificationOutlet, FleetPortFactory } from '../shared/fleet-host'
import type { FleetPushService } from './fleet-push'

// Host-provided seams for the daemon's fleet runtime. The runtime owns scheduling,
// policy and Port behavior; the host owns transport, authorization and routing.
export interface FleetHostContext {
  /** Publishes a notification to this desktop's local hint stream. */
  readonly outlet: FleetNotificationOutlet
  /** Root for runtime-owned state, independent of remote/push bookkeeping. */
  readonly stateDirectory: string
  readonly log: (line: string) => void
  /** True only while the verified peer certificate holds an active network grant. */
  readonly authorizesDevice: (peerCertificateSHA256: string) => boolean
  /** Host-managed APNs service; call `notify` when a runtime event needs a push. */
  readonly fleetPush: FleetPushService
}

export interface FleetHostRuntime {
  /** Serves both desktop local requests and paired-iPhone fleet requests. */
  readonly ports: FleetPortFactory
  /** Starts scheduling, sync and runtime-owned handlers after the host authority exists. */
  start?(): Promise<void> | void
  /** Extra authenticated device routes owned by the runtime. */
  readonly remoteRoutes?: readonly AuthenticatedRemoteRoute[]
  /** Runs after a paired device grant is revoked. */
  readonly onPeerRevoked?: (peerCertificateSHA256: string) => void | Promise<void>
  dispose?(): Promise<void> | void
}

/**
 * Single initialization seam for the fleet business runtime. The host wires the
 * returned ports into local ops, the `fleet` remote route, desktop hints and the
 * shared push service, so a runtime never reaches into transport or pairing state.
 */
export type FleetHostRuntimeFactory = (context: FleetHostContext) => FleetHostRuntime | undefined
