import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { intentMatches } from '../src/renderer/components/RemoteChatShared'
import type { DesktopRemoteContext, DesktopRemoteIntent } from '../src/shared/desktop-remote'

const require = createRequire(import.meta.url)
const { shrinkSequence, formatReproSteps, WEIRD_TEXT } = require('./ui-monkey-harness.cjs') as {
  shrinkSequence: <T>(actions: T[], predicate: (candidate: T[]) => Promise<boolean> | boolean, maxReplays?: number) => Promise<T[]>
  formatReproSteps: (actions: Array<Record<string, unknown>>) => string[]
  WEIRD_TEXT: string[]
}

describe('ui-monkey-harness', () => {
  it('shrinks a 120-step trace down to the minimal 3-step failure sequence', async () => {
    const trace = Array.from({ length: 120 }, (_, index) => ({ type: 'click', id: index }))
    // Only the ordered trio (14 -> 57 -> 118) triggers the invariant failure.
    const fails = (candidate: Array<{ id: number }>) => {
      const i1 = candidate.findIndex((step) => step.id === 14)
      const i2 = i1 >= 0 ? candidate.findIndex((step, idx) => idx > i1 && step.id === 57) : -1
      const i3 = i2 >= 0 ? candidate.findIndex((step, idx) => idx > i2 && step.id === 118) : -1
      return i1 >= 0 && i2 > i1 && i3 > i2
    }
    const shrunk = await shrinkSequence(trace, fails, 80)
    expect(shrunk.map((step) => step.id)).toEqual([14, 57, 118])
  })

  it('formats minimized traces into concise human-readable repro steps', () => {
    const steps = formatReproSteps([
      { type: 'click', match: { text: 'Remote prompt' }, count: 1 },
      { type: 'switch_burst', targets: [{ match: { text: '分析' } }, { match: { text: '机器' } }] },
      { type: 'type', match: { aria: '描述任务' }, text: '{{[[%%]]}}', submit: true }
    ])
    expect(steps).toEqual([
      '1. 点击「Remote prompt」',
      '2. 快速来回切换点击「分析」↔「机器」',
      '3. 在「描述任务」输入 "{{[[%%]]}}" 并按回车'
    ])
    expect(WEIRD_TEXT.some((sample) => sample.includes('<script>'))).toBe(true)
  })

  it('guards intentMatches against malformed intent payloads without crashing', () => {
    const context: DesktopRemoteContext = { cwd: '/fixture/remote', providerId: 'claude', externalSessionId: 'remote-1' }
    const malformed = { status: 'failed', reason: 'fixture' } as unknown as DesktopRemoteIntent
    expect(() => intentMatches(malformed, context)).not.toThrow()
    expect(intentMatches(malformed, context)).toBe(false)
  })
})
