import { expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAppSessionStore } from './app-store'

it('keeps a row written inside the mirror hook of a removal', () => {
  const dir = mkdtempSync(join(tmpdir(), 'scry-remove-interleave-'))
  try {
    const app = createAppSessionStore(dir)
    app.record({ providerId: 'claude', runtimeProvider: 'claude_sdk', cwd: '/repo',
      runId: 'run-old', externalSessionId: 'native-old', prompt: 'old row' })
    let interleaved = false
    const remover = createAppSessionStore(dir, () => {
      if (interleaved) return
      interleaved = true
      app.record({ providerId: 'claude', runtimeProvider: 'claude_sdk', cwd: '/repo',
        runId: 'run-new', externalSessionId: 'native-new', prompt: 'new row' })
    })
    remover.remove({ providerId: 'claude', cwd: '/repo', externalSessionId: 'native-old' })
    expect(interleaved).toBe(true)
    const ids = createAppSessionStore(dir).load().map((row) => row.externalSessionId)
    expect(ids).toEqual(['native-new'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
