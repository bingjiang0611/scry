import { describe, expect, it } from 'vitest'
import { runDws } from './dws'

describe('dws runner', () => {
  it('reports oversized stdout as invalid_output even when the child ignores SIGTERM', async () => {
    const script = "process.on('SIGTERM', () => {}); process.stdout.write('x'.repeat(9 * 1024 * 1024)); setTimeout(() => {}, 10_000)"
    const result = await runDws({
      binary: process.execPath,
      args: ['-e', script],
      timeoutMs: 5_000
    })
    expect(result).toEqual({ ok: false, error: { code: 'invalid_output', message: 'dws 返回内容过大' } })
  }, 10_000)
})
