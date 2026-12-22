import { useSyncExternalStore } from 'react'
import type { RemotePairingSnapshot } from '../remote-pairing-store'
import { remotePairingSnapshot, subscribeRemotePairing } from '../remote-pairing-store'

export function useRemotePairing(): RemotePairingSnapshot {
  return useSyncExternalStore(subscribeRemotePairing, remotePairingSnapshot, remotePairingSnapshot)
}
