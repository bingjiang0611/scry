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

  it('keeps a native continuation distinct from a foreground listener left attached after settle', async () => {
    const script = [
      "const readline = require('node:readline')",
      "const rl = readline.createInterface({ input: process.stdin })",
      "const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n')",
      "rl.on('line', (line) => {",
      "  const command = JSON.parse(line)",
      "  if (command.type !== 'sequence') return",
      "  send({ type: 'agent_start' })",
      "  send({ type: 'agent_settled' })",
      "  send({ type: 'agent_start' })",
      "  send({ type: 'agent_settled' })",
      "  send({ type: 'response', id: command.id, success: true, data: {} })",
      "})"
    ].join('\n')
    const rpc = PiRpcProcess.start(
      { executable: process.execPath } as never,
      ['-e', script],
      { PATH: process.env.PATH ?? '' }
    )
    const foregrounds: boolean[] = []
    const off = [
      rpc.onEvent(() => undefined),
      rpc.onSessionEvent((event, foreground) => {
        if (event.type === 'agent_start') foregrounds.push(foreground)
        return true
      })
    ]
    try {
      rpc.beginForegroundTurn()
      await rpc.send({ type: 'sequence' }, 3_000)
      expect(foregrounds).toEqual([true, false])
    } finally {
      for (const detach of off) detach()
      await rpc.close()
    }
  })
})
