import { once } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { PiRpcProcess } from './pi-rpc'

describe('Pi RPC process signals', () => {
  it('does not signal a process group after exit even before the stdio close event', async () => {
    const rpc = PiRpcProcess.start({ executable: process.execPath } as never, ['-e', ''], {})
    const closed = once(rpc.child, 'close')
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true)
    try {
      rpc.child.once('exit', () => {
        rpc.terminate()
        rpc.forceTerminate()
      })
      await closed
      expect(kill.mock.calls.filter(([pid]) => pid === -rpc.child.pid!)).toEqual([])
    } finally {
      kill.mockRestore()
    }
  })
})
