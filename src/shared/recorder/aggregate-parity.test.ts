import { describe, expect, it } from 'vitest'
import type { TraceEvent } from '../trace'
import { aggregateTurnEvidence as aggregateFromRecorder } from '../../core/turn-recorder/aggregate'
import { aggregateTurnEvidence as aggregateFromAppCopy } from './aggregate'

/**
 * W23 S4 copied the recorder's aggregation into the App. The two copies now evolve
 * independently, so this parity check pins the behaviour they must share today: the App's
 * copy of `aggregateTurnEvidence` must produce exactly what the recorder's still produces
 * for the same events. Delete it only when the two copies are meant to differ, and record
 * that in docs/plans/remote-runtime-v2/recorder-split-provenance.md.
 */

const TS = '2026-10-11T00:00:00Z'

function diffEvents(repoCount: number, changed: Set<string>): TraceEvent[] {
  return Array.from({ length: repoCount }, (_, index) => {
    const repoRoot = `/repo/${index}`
    return {
      id: String(index),
      ts: TS,
      runId: 'r',
      kind: 'harness' as const,
      stage: 'turn_diff',
      turnDiff: {
        version: 1 as const,
        status: 'captured' as const,
        repoRoot,
        files: changed.has(repoRoot)
          ? [{ path: `${repoRoot}/file.ts`, change: 'modified' as const, added: 1, deleted: 1 }]
          : [],
        beforeAt: TS,
        afterAt: TS,
        captureMs: 1,
        cleanup: 'ok' as const,
        repositoryLocation: {
          remote: `example.invalid/group/repo-${index}`,
          remoteStatus: 'observed' as const,
          branch: 'main',
          branchStatus: 'observed' as const,
          commitBefore: 'a'.repeat(40),
          commitStatus: 'observed' as const
        }
      }
    }
  })
}

function fixtureEvents(): TraceEvent[] {
  return [
    { id: 'e1', ts: TS, runId: 'r', kind: 'harness', stage: 'prompt', text: 'fix the failing test' },
    {
      id: 'e2', ts: TS, runId: 'r', kind: 'tool', stage: 'tool_call', tool: 'Read',
      filePath: 'src/app.ts', fileOp: 'read', toolUseId: 't1', input: { path: 'src/app.ts' }
    },
    {
      id: 'e3', ts: TS, runId: 'r', kind: 'tool', stage: 'tool_result', tool: 'Read',
      toolUseId: 't1', output: 'export const app = 1', isError: false
    },
    {
      id: 'e4', ts: TS, runId: 'r', kind: 'assistant', stage: 'message',
      text: 'Patched the module.', usage: { inputTokens: 120, outputTokens: 30, cacheReadTokens: 10 }
    },
    {
      id: 'e5', ts: TS, runId: 'r', kind: 'harness', stage: 'turn_diff',
      turnDiff: {
        version: 1, status: 'captured', repoRoot: '/repo/0',
        files: [{ path: 'src/app.ts', change: 'modified', added: 3, deleted: 1, patchStatus: 'truncated' }],
        beforeAt: TS, afterAt: TS, captureMs: 4, cleanup: 'ok', reason: 'baseline_after_write'
      }
    },
    { id: 'e6', ts: TS, runId: 'r', kind: 'harness', stage: 'task_error', isError: true, text: 'one tool failed' }
  ] as TraceEvent[]
}

describe('W23 S4: App copy of aggregateTurnEvidence matches the recorder', () => {
  it('agrees on a mixed turn with usage, tool content, a truncated diff and an error', () => {
    const events = fixtureEvents()
    expect(aggregateFromAppCopy({ events, userText: 'fix the failing test', source: 'scry_provider_adapter' }))
      .toEqual(aggregateFromRecorder({ events, userText: 'fix the failing test', source: 'scry_provider_adapter' }))
  })

  it('agrees on repository location budgeting across 45 repositories', () => {
    const changed = new Set(['/repo/42', '/repo/43', '/repo/44'])
    const events = diffEvents(45, changed)
    const app = aggregateFromAppCopy({ events })
    expect(app).toEqual(aggregateFromRecorder({ events }))
    expect(app.diff.value).toHaveLength(45)
    expect((app.diff.value ?? []).filter((diff) => diff.repositoryLocation)).toHaveLength(32)
  })
})