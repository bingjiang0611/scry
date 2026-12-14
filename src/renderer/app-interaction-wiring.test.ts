import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const source = readFileSync(new URL('./app-interaction.tsx', import.meta.url), 'utf8')

// The hook is only reached if the caller goes through it: building the identity here again is exactly
// the regression that shipped once, and nothing else in the suite would notice.
describe('app-interaction host queue wiring', () => {
  it('asks for the queue through the hook that resolves the session identity', () => {
    expect(source).toContain('useActiveSessionHostQueue(')
    expect(source).not.toContain('hostQueueSessionIdentity(')
    expect(source).not.toContain('useSessionHostQueueWithRelease(')
  })
})
