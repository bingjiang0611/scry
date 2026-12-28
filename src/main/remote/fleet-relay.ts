import { Duplex } from 'node:stream'
import { WebSocket } from 'undici'
import { MAX_RELAY_WS_MESSAGE_BYTES, relayDispatcher } from './relay-connect-ws'

// Device-side leg for the existing Scry byte relay. The relay is only an
// untrusted rendezvous: the paired peer pins the host's inner CA and every
// byte after the WebSocket upgrade stays inside inner TLS 1.3 mTLS, exactly as
// with the iOS device client. No new service or credential is introduced.

export type FleetRelayTLS = 'system' | 'plaintext'

export interface FleetRelayEndpoint {
  kind: 'relay'
  relayHost: string
  relayPort: number
  relayTLS: FleetRelayTLS
}

export function fleetRelayUrl(endpoint: Omit<FleetRelayEndpoint, 'kind'>, hostId: string, mode: 'run' | 'pair'): string {
  const scheme = endpoint.relayTLS === 'plaintext' ? 'ws' : 'wss'
  const host = endpoint.relayHost.includes(':') && !endpoint.relayHost.startsWith('[')
    ? `[${endpoint.relayHost}]`
    : endpoint.relayHost
  return `${scheme}://${host}:${endpoint.relayPort}/?host=${encodeURIComponent(hostId)}&mode=${mode}`
}

// Returns a Duplex that emits `connect` once the outer WebSocket is open. The
// caller runs inner TLS over it after that event; writing before `connect` is
// not expected and is rejected by the WebSocket.
export function createFleetRelayLeg(
  endpoint: Omit<FleetRelayEndpoint, 'kind'>,
  hostId: string,
  mode: 'run' | 'pair'
): Duplex {
  const ws = new WebSocket(fleetRelayUrl(endpoint, hostId, mode), { dispatcher: relayDispatcher })
  ws.binaryType = 'arraybuffer'
  let closed = false
  const duplex = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      if (closed) { callback(new Error('fleet_relay_leg_closed')); return }
      const bytes = chunk as Buffer
      try {
        for (let offset = 0; offset < bytes.length; offset += MAX_RELAY_WS_MESSAGE_BYTES) {
          ws.send(bytes.subarray(offset, offset + MAX_RELAY_WS_MESSAGE_BYTES))
        }
        callback()
      } catch (error) { callback(error as Error) }
    },
    final(callback) {
      // Give the peer a bounded chance to read the final TLS record before the
      // WebSocket tears down the device side.
      const timer = setTimeout(() => { try { ws.close(1000) } catch { /* already closing */ } }, 5_000)
      timer.unref()
      callback()
    },
    destroy(error, callback) {
      if (!closed) { closed = true; try { ws.close(1000) } catch { /* already closing */ } }
      callback(error)
    }
  })
  ws.addEventListener('open', () => { if (!duplex.destroyed) duplex.emit('connect') })
  ws.addEventListener('message', (event) => {
    const data = event.data
    if (typeof data === 'string') return
    if (!closed && !duplex.destroyed) duplex.push(Buffer.from(data as ArrayBuffer))
  })
  ws.addEventListener('error', () => {
    closed = true
    if (!duplex.destroyed) duplex.destroy(new Error('fleet_relay_ws_error'))
  })
  ws.addEventListener('close', () => {
    closed = true
    // Buffered frames were pushed before close; end the stream instead of
    // discarding them. The inner TLS socket observes EOF.
    if (!duplex.destroyed) duplex.push(null)
  })
  return duplex
}
