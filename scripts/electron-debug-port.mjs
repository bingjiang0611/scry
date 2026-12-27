import { once } from 'node:events'
import { createServer } from 'node:net'
import { promisify } from 'node:util'

export async function freePort() {
  const probes = []
  try {
    // Electron treats 65535 as an automatic port. Keep it bound while asking
    // the OS for a second port so it cannot hand back the same number.
    while (probes.length < 2) {
      const server = createServer()
      await once(server.listen(0, '127.0.0.1'), 'listening')
      probes.push(server)
      const address = server.address()
      if (address && typeof address !== 'string' && address.port > 0 && address.port < 65535) return address.port
    }
    throw new Error('No usable Electron debugging port on loopback')
  } finally {
    await Promise.all(probes.map(server => promisify(server.close).call(server)))
  }
}
