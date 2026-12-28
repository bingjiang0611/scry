import { EventEmitter } from 'node:events'
import { createServer } from 'node:net'
import { afterEach, expect, it, vi } from 'vitest'
import { freePort } from './electron-security-cdp.mjs'

vi.mock('node:net', async importOriginal => ({ ...await importOriginal(), createServer: vi.fn() }))

const held = new Set()

function offer(nextPort, closeError) {
  createServer.mockImplementationOnce(() => {
    const server = new EventEmitter()
    let port
    server.listen = (requested, host, ready) => {
      expect([requested, host]).toEqual([0, '127.0.0.1'])
      port = typeof nextPort === 'function' ? nextPort() : nextPort
      if (ready) server.once('listening', ready)
      queueMicrotask(() => {
        if (port instanceof Error) return server.emit('error', port)
        held.add(server)
        server.emit('listening')
      })
      return server
    }
    server.address = () => ({ port })
    server.close = done => { held.delete(server); done(closeError) }
    return server
  })
}

afterEach(() => {
  createServer.mockReset()
  expect(held.size).toBe(0)
})

it('uses the highest port Electron accepts without probing twice', async () => {
  offer(65534)
  await expect(freePort()).resolves.toBe(65534)
})

it('does not send the driver to port 65535 when Electron would pick a different one', async () => {
  offer(65535)
  // The OS can recycle a port as soon as the previous probe lets go.
  offer(() => [...held].some(server => server.address().port === 65535) ? 50123 : 65535)
  await expect(freePort()).resolves.toBe(50123)
})

it('fails if neither probe reports a usable debug port', async () => {
  offer(65535)
  offer(65535)
  await expect(freePort()).rejects.toThrow(/port/i)
})

it('releases the first port when the second bind fails', async () => {
  offer(65535)
  offer(new Error('bind failed'))
  await expect(freePort()).rejects.toThrow('bind failed')
})

it('does not launch against a port the probe failed to release', async () => {
  offer(53000, new Error('close failed'))
  await expect(freePort()).rejects.toThrow('close failed')
})
