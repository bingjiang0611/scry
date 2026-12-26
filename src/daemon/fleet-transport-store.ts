import { chmodSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { createPrivateKey, createPublicKey, randomUUID, X509Certificate as NodeCertificate } from 'node:crypto'
import { dirname, join } from 'node:path'
import { verifyCSR } from '../main/remote/enrollment'
import { generateDesktopDeviceIdentity } from '../main/remote/desktop-transport'
import {
  FLEET_MAX_HOSTS, FLEET_MAX_PEERS, HASH, UUID, fleetDigest, validFleetLabel, validFleetMachineId,
  validateAnchorPEM, validateEndpoint, type FleetStoredPeer, type StoredFleetHost, type StoredFleetIdentity
} from './fleet-transport-protocol'

// Daemon-owned fleet state. It is separate from the App's safeStorage vault:
// the daemon generates and keeps its own device identity and paired peer
// records under the private daemon state directory, so background scheduling
// does not depend on the desktop App remaining open and never copies App
// credentials.

const IDENTITY_FILE = 'device-identity.json'
const PEERS_FILE = 'peers.json'
const HOSTS_FILE = 'host-registry.json'

function ensurePrivateDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)
}

function writePrivateAtomic(path: string, contents: string): void {
  const tmp = `${path}.tmp-${randomUUID()}`
  const fd = openSync(tmp, 'wx', 0o600)
  try {
    writeSync(fd, contents)
    fsyncSync(fd)
  } finally { closeSync(fd) }
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
  const dir = openSync(dirname(path), 'r')
  try { fsyncSync(dir) } finally { closeSync(dir) }
}

function readJson(path: string): unknown | undefined {
  try { return JSON.parse(readFileSync(path, 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new Error('fleet_state_corrupt')
  }
}

function exactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).sort().join('\0') === [...keys].sort().join('\0')
}

function spkiDigest(publicKey: ReturnType<typeof createPublicKey>): string {
  return fleetDigest(new Uint8Array(publicKey.export({ type: 'spki', format: 'der' })))
}

export function validateStoredIdentity(value: unknown, expectedMachineId?: string): StoredFleetIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('fleet_identity_corrupt')
  const input = value as Record<string, unknown>
  if (!exactKeys(input, ['version', 'machineId', 'keyPEM', 'csrPEM', 'bootstrapCertPEM', 'publicKeySHA256', 'createdAt']) ||
      input.version !== 1 || typeof input.machineId !== 'string' || typeof input.keyPEM !== 'string' ||
      typeof input.csrPEM !== 'string' || typeof input.bootstrapCertPEM !== 'string' ||
      typeof input.publicKeySHA256 !== 'string' || !HASH.test(input.publicKeySHA256) ||
      typeof input.createdAt !== 'number' || !Number.isSafeInteger(input.createdAt) ||
      Buffer.byteLength(input.keyPEM) > 32_768 || Buffer.byteLength(input.csrPEM) > 32_768 ||
      Buffer.byteLength(input.bootstrapCertPEM) > 32_768) throw new Error('fleet_identity_corrupt')
  if (expectedMachineId !== undefined && input.machineId !== expectedMachineId) throw new Error('fleet_machine_identity_changed')
  let derived: string
  try { derived = spkiDigest(createPublicKey(createPrivateKey(input.keyPEM))) } catch { throw new Error('fleet_identity_corrupt') }
  if (derived !== input.publicKeySHA256) throw new Error('fleet_identity_corrupt')
  let bootstrap: NodeCertificate
  try { bootstrap = new NodeCertificate(input.bootstrapCertPEM) } catch { throw new Error('fleet_identity_corrupt') }
  if (!bootstrap.verify(bootstrap.publicKey) || fleetDigest(new Uint8Array(bootstrap.publicKey.export({ type: 'spki', format: 'der' }))) !== input.publicKeySHA256) {
    throw new Error('fleet_identity_corrupt')
  }
  return {
    version: 1,
    machineId: input.machineId,
    keyPEM: input.keyPEM,
    csrPEM: input.csrPEM,
    bootstrapCertPEM: input.bootstrapCertPEM,
    publicKeySHA256: input.publicKeySHA256,
    createdAt: input.createdAt
  }
}

export async function loadOrCreateFleetIdentity(directory: string, machineId: string, now = Date.now()): Promise<StoredFleetIdentity> {
  ensurePrivateDirectory(directory)
  const path = join(directory, IDENTITY_FILE)
  const stored = readJson(path)
  if (stored !== undefined) {
    const identity = validateStoredIdentity(stored, machineId)
    const csr = await verifyCSR(identity.csrPEM).catch(() => { throw new Error('fleet_identity_corrupt') })
    if (csr.publicKeySHA256 !== identity.publicKeySHA256) throw new Error('fleet_identity_corrupt')
    return identity
  }
  // A missing file is a first run. A corrupt file above fails closed instead of
  // silently rotating the machine identity and its peer bindings.
  const generated = await generateDesktopDeviceIdentity()
  const verified = await verifyCSR(generated.csrPEM).catch(() => { throw new Error('fleet_identity_corrupt') })
  if (verified.publicKeySHA256 !== generated.publicKeySHA256) throw new Error('fleet_identity_corrupt')
  const identity: StoredFleetIdentity = {
    version: 1,
    machineId,
    keyPEM: generated.keyPEM,
    csrPEM: generated.csrPEM,
    bootstrapCertPEM: generated.bootstrapCertPEM,
    publicKeySHA256: generated.publicKeySHA256,
    createdAt: now
  }
  writePrivateAtomic(path, JSON.stringify(identity))
  return identity
}

function validatePeer(raw: unknown): FleetStoredPeer {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('fleet_peers_corrupt')
  const input = raw as Record<string, unknown>
  const optional = ['certificatePEM', 'certificateExpiresAt', 'deviceId', 'pending', 'pairedAt']
  const required = ['id', 'label', 'hostId', 'anchorPEM', 'anchorSHA256', 'endpoint', 'identityPublicKeySHA256', 'autoConnect']
  const keys = Object.keys(input)
  if (keys.some((key) => !required.includes(key) && !optional.includes(key)) ||
      required.some((key) => !(key in input))) throw new Error('fleet_peers_corrupt')
  if (!validFleetMachineId(input.id) ||
      !validFleetLabel(input.label) || typeof input.hostId !== 'string' || !UUID.test(input.hostId) ||
      typeof input.identityPublicKeySHA256 !== 'string' || !HASH.test(input.identityPublicKeySHA256) ||
      typeof input.autoConnect !== 'boolean') throw new Error('fleet_peers_corrupt')
  const anchor = validateAnchorPEM(input.anchorPEM)
  if (anchor.anchorSHA256 !== input.anchorSHA256) throw new Error('fleet_peers_corrupt')
  const endpoint = validateEndpoint(input.endpoint)
  const peer: FleetStoredPeer = {
    id: input.id,
    label: input.label,
    hostId: input.hostId,
    anchorPEM: anchor.anchorPEM,
    anchorSHA256: anchor.anchorSHA256,
    endpoint,
    identityPublicKeySHA256: input.identityPublicKeySHA256,
    autoConnect: input.autoConnect
  }
  if (input.certificatePEM !== undefined) {
    if (typeof input.certificatePEM !== 'string' || Buffer.byteLength(input.certificatePEM) > 32_768 ||
        typeof input.certificateExpiresAt !== 'number' || !Number.isSafeInteger(input.certificateExpiresAt) ||
        typeof input.deviceId !== 'string' || !UUID.test(input.deviceId)) throw new Error('fleet_peers_corrupt')
    let cert: NodeCertificate
    try { cert = new NodeCertificate(input.certificatePEM) } catch { throw new Error('fleet_peers_corrupt') }
    const anchorCert = new NodeCertificate(anchor.anchorPEM)
    if (!cert.checkIssued(anchorCert) || !cert.verify(anchorCert.publicKey) || cert.ca ||
        Date.parse(cert.validTo) !== input.certificateExpiresAt) throw new Error('fleet_peers_corrupt')
    if (spkiDigest(createPublicKey(input.certificatePEM)) !== input.identityPublicKeySHA256) throw new Error('fleet_peers_corrupt')
    peer.certificatePEM = input.certificatePEM
    peer.certificateExpiresAt = input.certificateExpiresAt
    peer.deviceId = input.deviceId
  } else if (input.certificateExpiresAt !== undefined || input.deviceId !== undefined) {
    throw new Error('fleet_peers_corrupt')
  }
  if (input.pending !== undefined) {
    const pending = input.pending
    if (!pending || typeof pending !== 'object' || Array.isArray(pending) ||
        !exactKeys(pending as Record<string, unknown>, ['pairingId', 'secret', 'expiresAt', 'publicKeySHA256'])) throw new Error('fleet_peers_corrupt')
    const p = pending as Record<string, unknown>
    if (typeof p.pairingId !== 'string' || !UUID.test(p.pairingId) || typeof p.secret !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(p.secret) || typeof p.expiresAt !== 'number' || !Number.isSafeInteger(p.expiresAt) ||
        typeof p.publicKeySHA256 !== 'string' || !HASH.test(p.publicKeySHA256)) throw new Error('fleet_peers_corrupt')
    peer.pending = { pairingId: p.pairingId, secret: p.secret, expiresAt: p.expiresAt, publicKeySHA256: p.publicKeySHA256 }
  }
  if (input.pairedAt !== undefined) {
    if (typeof input.pairedAt !== 'number' || !Number.isSafeInteger(input.pairedAt)) throw new Error('fleet_peers_corrupt')
    peer.pairedAt = input.pairedAt
  }
  return peer
}

export function loadPeers(directory: string, identityPublicKeySHA256: string): Map<string, FleetStoredPeer> {
  ensurePrivateDirectory(directory)
  const raw = readJson(join(directory, PEERS_FILE))
  if (raw === undefined) return new Map()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('fleet_peers_corrupt')
  const value = raw as Record<string, unknown>
  if (!exactKeys(value, ['version', 'peers']) || value.version !== 1 || !Array.isArray(value.peers) || value.peers.length > FLEET_MAX_PEERS) {
    throw new Error('fleet_peers_corrupt')
  }
  const validated = value.peers.map((item) => validatePeer(item))
  if (new Set(validated.map((peer) => peer.id)).size !== validated.length) throw new Error('fleet_peers_corrupt')
  // A peer bound to an older local device identity cannot be used with the
  // current keypair; drop it so a fresh operator-approved pairing replaces it.
  const peers = validated.filter((peer) => peer.identityPublicKeySHA256 === identityPublicKeySHA256)
  return new Map(peers.map((peer) => [peer.id, peer]))
}

export function savePeers(directory: string, peers: Iterable<FleetStoredPeer>): void {
  ensurePrivateDirectory(directory)
  const list = [...peers]
  if (list.length > FLEET_MAX_PEERS) throw new Error('fleet_peer_capacity_exceeded')
  writePrivateAtomic(join(directory, PEERS_FILE), JSON.stringify({ version: 1, peers: list }))
}

export interface FleetPairingExpectation {
  pairingId: string
  machineId: string
  label?: string
  expiresAt: number
}

export interface FleetHostRegistry {
  list(): readonly StoredFleetHost[]
  expectPairing(input: FleetPairingExpectation, now?: number): void
  pendingPairing(pairingId: string, now?: number): FleetPairingExpectation | undefined
  pendingPairings(now?: number): readonly FleetPairingExpectation[]
  approvePairing(input: {
    pairingId: string
    identityKey: string
    deviceId: string
    label: string
    boundAt: number
  }, identityActive: (identityKey: string) => boolean, now?: number): StoredFleetHost
  cancelPairing(pairingId: string): void
  removeByDevice(deviceId: string): number
}

export function openHostRegistry(directory: string): FleetHostRegistry {
  ensurePrivateDirectory(directory)
  const path = join(directory, HOSTS_FILE)
  const load = (): { hosts: StoredFleetHost[]; pairings: FleetPairingExpectation[] } => {
    const raw = readJson(path)
    if (raw === undefined) return { hosts: [], pairings: [] }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('fleet_host_registry_corrupt')
    const value = raw as Record<string, unknown>
    const allowed = ['version', 'hosts', 'pairings']
    if (Object.keys(value).some((key) => !allowed.includes(key)) || value.version !== 1 || !Array.isArray(value.hosts) ||
        value.hosts.length > FLEET_MAX_HOSTS ||
        (value.pairings !== undefined && (!Array.isArray(value.pairings) || value.pairings.length > FLEET_MAX_HOSTS))) {
      throw new Error('fleet_host_registry_corrupt')
    }
    const hosts = value.hosts.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('fleet_host_registry_corrupt')
      const host = item as Record<string, unknown>
      if (!exactKeys(host, ['machineId', 'label', 'identityKey', 'deviceId', 'boundAt']) ||
          !validFleetMachineId(host.machineId) ||
          !validFleetLabel(host.label) || typeof host.identityKey !== 'string' || !HASH.test(host.identityKey) ||
          typeof host.deviceId !== 'string' || !UUID.test(host.deviceId) ||
          typeof host.boundAt !== 'number' || !Number.isSafeInteger(host.boundAt)) throw new Error('fleet_host_registry_corrupt')
      return {
        machineId: host.machineId,
        label: host.label,
        identityKey: host.identityKey,
        deviceId: host.deviceId,
        boundAt: host.boundAt
      }
    })
    const pairings = (value.pairings ?? []).map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('fleet_host_registry_corrupt')
      const pairing = item as Record<string, unknown>
      const keys = Object.keys(pairing)
      if (keys.some((key) => !['pairingId', 'machineId', 'label', 'expiresAt'].includes(key)) ||
          typeof pairing.pairingId !== 'string' || !UUID.test(pairing.pairingId) ||
          !validFleetMachineId(pairing.machineId) ||
          (pairing.label !== undefined && !validFleetLabel(pairing.label)) ||
          typeof pairing.expiresAt !== 'number' || !Number.isSafeInteger(pairing.expiresAt)) {
        throw new Error('fleet_host_registry_corrupt')
      }
      return {
        pairingId: pairing.pairingId,
        machineId: pairing.machineId,
        ...(pairing.label !== undefined ? { label: pairing.label } : {}),
        expiresAt: pairing.expiresAt
      }
    })
    if (new Set(pairings.map((pairing) => pairing.pairingId)).size !== pairings.length) throw new Error('fleet_host_registry_corrupt')
    return { hosts, pairings }
  }
  let state = load()
  const save = (next: { hosts: StoredFleetHost[]; pairings: FleetPairingExpectation[] }): void => {
    writePrivateAtomic(path, JSON.stringify({ version: 1, hosts: next.hosts, pairings: next.pairings }))
    state = next
  }
  const activePairings = (now: number): FleetPairingExpectation[] => state.pairings.filter((pairing) => pairing.expiresAt > now)
  return {
    list: () => state.hosts.map((host) => ({ ...host })),
    expectPairing(input, now = Date.now()) {
      if (!UUID.test(input.pairingId) || !validFleetMachineId(input.machineId) ||
          (input.label !== undefined && !validFleetLabel(input.label)) ||
          !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now) throw new Error('fleet_pairing_expectation_invalid')
      const existing = state.pairings.find((pairing) => pairing.pairingId === input.pairingId)
      if (existing && (existing.machineId !== input.machineId || existing.label !== input.label)) {
        throw new Error('fleet_machine_mismatch')
      }
      const kept = activePairings(now).filter((pairing) => pairing.pairingId !== input.pairingId)
      const next = [...kept, {
        pairingId: input.pairingId,
        machineId: input.machineId,
        ...(input.label !== undefined ? { label: input.label } : {}),
        expiresAt: input.expiresAt
      }]
      if (next.length > FLEET_MAX_HOSTS) throw new Error('fleet_host_capacity_exceeded')
      save({ ...state, pairings: next })
    },
    pendingPairing(pairingId, now = Date.now()) {
      const found = activePairings(now).find((pairing) => pairing.pairingId === pairingId)
      return found ? { ...found } : undefined
    },
    pendingPairings(now = Date.now()) {
      return activePairings(now).map((pairing) => ({ ...pairing }))
    },
    approvePairing(input, identityActive, now = Date.now()) {
      const pairing = activePairings(now).find((candidate) => candidate.pairingId === input.pairingId)
      if (!pairing) {
        if (state.pairings.some((candidate) => candidate.pairingId === input.pairingId)) throw new Error('fleet_pairing_expired')
        throw new Error('fleet_pairing_not_expected')
      }
      const byKey = state.hosts.find((host) => host.identityKey === input.identityKey)
      if (byKey && byKey.machineId !== pairing.machineId) throw new Error('fleet_machine_mismatch')
      const byMachine = state.hosts.find((host) => host.machineId === pairing.machineId)
      if (byMachine && byMachine.identityKey !== input.identityKey && identityActive(byMachine.identityKey)) {
        throw new Error('fleet_machine_conflict')
      }
      const nextHosts = byKey
        ? (byKey.deviceId === input.deviceId && byKey.label === input.label
            ? state.hosts
            : state.hosts.map((host) => host.identityKey === input.identityKey
                ? { ...host, label: input.label, deviceId: input.deviceId, boundAt: input.boundAt }
                : host))
        : [
            ...state.hosts.filter((host) => host.machineId !== pairing.machineId),
            {
              machineId: pairing.machineId,
              label: input.label,
              identityKey: input.identityKey,
              deviceId: input.deviceId,
              boundAt: input.boundAt
            }
          ]
      if (nextHosts.length > FLEET_MAX_HOSTS) throw new Error('fleet_host_capacity_exceeded')
      const bound = nextHosts.find((host) => host.identityKey === input.identityKey)!
      save({
        hosts: nextHosts,
        pairings: state.pairings.filter((candidate) => candidate.pairingId !== input.pairingId)
      })
      return { ...bound }
    },
    cancelPairing(pairingId) {
      const next = state.pairings.filter((pairing) => pairing.pairingId !== pairingId)
      if (next.length !== state.pairings.length) save({ ...state, pairings: next })
    },
    removeByDevice(deviceId) {
      const next = state.hosts.filter((host) => host.deviceId !== deviceId)
      const removed = state.hosts.length - next.length
      if (removed > 0) save({ ...state, hosts: next })
      return removed
    }
  }
}

export function removeFleetStateForTests(directory: string): void {
  rmSync(directory, { recursive: true, force: true })
}
