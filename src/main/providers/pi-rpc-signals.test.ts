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
      "rl.on('line', (line) => {",
      "  const command = JSON.parse(line)",
      "  if (command.type === 'emit') process.stdout.write(JSON.stringify(command.event) + '\\n')",
      "  process.stdout.write(JSON.stringify({ type: 'response', id: command.id, success: true, data: {} }) + '\\n')",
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
        if (event.type === 'agent_start' || event.type === 'agent_settled') foregrounds.push(foreground)
        return true
      })
    ]
    const emit = (event: Record<string, unknown>) => rpc.send({ type: 'emit', event }, 3_000)
    try {
      rpc.beginForegroundTurn()
      await emit({ type: 'agent_start' })
      await emit({ type: 'agent_settled' })
      await emit({ type: 'agent_start' })
      expect(rpc.observer.nativeTurnActive).toBe(true)
      rpc.beginForegroundTurn()
      await emit({ type: 'agent_settled' })
      await emit({ type: 'agent_start' })
      expect(rpc.observer.nativeTurnActive).toBe(false)
      await emit({ type: 'agent_settled' })
      expect(foregrounds).toEqual([true, true, false, false, true, true])
    } finally {
      for (const detach of off) detach()
      await rpc.close()
    }
  })
})
