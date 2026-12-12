import type { RemoteStatus, RemotePendingPairing, RemoteDevice } from '../shared/remote'
import { REMOTE_ACCESS_COPY as copy } from './constants/copy'

// Pure projection for the trusted-LOCAL remote-access pairing screen. It maps
// the honest RemoteStatus envelope into a view model the component renders, and
// enforces the confirm-time safety check, with NO React or IPC. Kept in a .ts so
// the honesty semantics are unit-tested without the heavy Electron UI harness.
//
// Honesty rules encoded here (mirrors CLAUDE.md / src/shared/remote.ts):
//  - enabled:false is a real state ("远程访问未启用"), never an empty-but-ready host.
//  - relayConfigured:false is surfaced truthfully: the host pairs locally but no
//    device can reach it yet (dormant) — not shown as connected/ready.
//  - A pending device is only actionable once it reached awaiting_local_confirmation
//    AND exposes the key fingerprint the operator must compare.
//  - Revoked grants stay in the host's durable security state but are omitted
//    from the operator-facing list of currently paired devices.
//  - Confirming requires the operator-seen fingerprint to equal the pending
//    device's proven publicKeySHA256 (fail closed on mismatch/absence), matching
//    the main-process confirmPairing binding.

export type RemotePairingViewModel =
  | { kind: 'disabled' }
  | {
      kind: 'enabled'
      hostId: string
      anchorSHA256: string
      relayReady: boolean
      relayLabel: string
      relayHint?: string
      pending: PendingRow[]
      devices: DeviceRow[]
      hasActionablePending: boolean
    }

export interface PendingRow {
  pairingId: string
  label: string
  // Present + confirmable only in awaiting_local_confirmation with a fingerprint.
  fingerprint: string | null
  fingerprintShort: string | null
  confirmable: boolean
  statusText: string
  expiresAt: number
}

export interface DeviceRow {
  deviceId: string
  label: string
  statusText: string
  approvedViaText: string
  confirmedAt: number
  expiresAt: number
}

const HASH = /^[0-9a-f]{64}$/

export function shortFingerprint(hash: string): string {
  // Group the first bytes for eyeball comparison against the phone; never claim
  // more than we have (returns the raw value if it is not a full digest).
  if (!HASH.test(hash)) return hash
  return hash.slice(0, 16).replace(/(.{4})/g, '$1 ').trim().toUpperCase()
}

function projectPending(p: RemotePendingPairing): PendingRow {
  const confirmable = p.state === 'awaiting_local_confirmation' && typeof p.publicKeySHA256 === 'string' && HASH.test(p.publicKeySHA256)
  const fingerprint = confirmable ? (p.publicKeySHA256 as string) : null
  return {
    pairingId: p.pairingId,
    label: p.deviceLabel && p.deviceLabel.trim().length > 0 ? p.deviceLabel : copy.unnamedDevice,
    fingerprint,
    fingerprintShort: fingerprint ? shortFingerprint(fingerprint) : null,
    confirmable,
    statusText: confirmable ? copy.awaitingFingerprint : copy.deviceConnecting,
    expiresAt: p.expiresAt
  }
}

function projectDevice(d: RemoteDevice): DeviceRow {
  return {
    deviceId: d.deviceId,
    label: d.deviceLabel && d.deviceLabel.trim().length > 0 ? d.deviceLabel : copy.unnamedDevice,
    statusText: copy.paired,
    approvedViaText: copy.approvedViaLabel(d.approvedVia),
    confirmedAt: d.confirmedAt,
    expiresAt: d.expiresAt
  }
}

function relayStatus({ relayConfigured, relay }: Extract<RemoteStatus, { enabled: true }>) {
  if (!relayConfigured) return { relayReady: false, relayLabel: copy.relayDormant, relayHint: copy.relayDormantEffect }
  if (!relay) return { relayReady: false, relayLabel: copy.relayConfigured, relayHint: copy.relayUnknown }
  if (relay.waiting || relay.active) return { relayReady: true, relayLabel: copy.relayOnline }
  if (relay.opening) return { relayReady: false, relayLabel: copy.relayConnecting }
  return { relayReady: false, relayLabel: copy.relayOffline, relayHint: copy.relayRetry }
}

export function projectRemote(status: RemoteStatus): RemotePairingViewModel {
  if (!status.enabled) return { kind: 'disabled' }
  const pending = status.pending.map(projectPending)
  return {
    kind: 'enabled',
    hostId: status.hostId,
    anchorSHA256: status.anchorSHA256,
    ...relayStatus(status),
    pending,
    devices: status.devices.filter((device) => !device.revoked).map(projectDevice),
    hasActionablePending: pending.some((row) => row.confirmable)
  }
}

// Guard the confirm action: the operator taps confirm for a specific pending
// row, and we pass back the exact fingerprint that row proved. This fails closed
// if the row is not confirmable, so a racing device that proved a different key
// can never be confirmed by an accidental tap.
export function confirmArguments(row: PendingRow): { pairingId: string; publicKeySHA256: string } {
  if (!row.confirmable || !row.fingerprint) throw new Error('pairing_row_not_confirmable')
  return { pairingId: row.pairingId, publicKeySHA256: row.fingerprint }
}
