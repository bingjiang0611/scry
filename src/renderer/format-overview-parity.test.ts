import { describe, expect, it } from 'vitest'
import type { TraceEvent } from '@shared/trace'
import {
  aggregateCalls,
  aggregateFiles,
  aggregateHooks,
  aggregateSegments,
  logicalCallEventsForTurn
} from './format'

describe('renderer overview parity with standalone recorder summary', () => {
  it('computes the pinned overview numbers for the shared reference event fixture', () => {
    const events: TraceEvent[] = [
      {
        id: 'bash',
        ts: '2026-01-01T00:00:00.000Z',
        runId: 'run-1',
        kind: 'tool',
        stage: 'tool:Bash',
        tool: 'Bash',
        name: 'Bash',
        toolUseId: 'bash-1',
        input: { command: "sed -n '1,20p' src/a.ts", cwd: '/repo' }
      },
      { id: 'bash-result', ts: '2026-01-01T00:00:00.010Z', runId: 'run-1', kind: 'tool', stage: 'tool_result', toolUseId: 'bash-1' },
      { id: 'skill', ts: '2026-01-01T00:00:00.020Z', runId: 'run-1', kind: 'skill', stage: 'skill:audit', name: 'audit' },
      { id: 'agent', ts: '2026-01-01T00:00:00.030Z', runId: 'run-1', kind: 'agent', stage: 'agent:worker', name: 'worker', toolUseId: 'agent-1' },
      { id: 'agent-result', ts: '2026-01-01T00:00:00.040Z', runId: 'run-1', kind: 'tool', stage: 'tool_result', toolUseId: 'agent-1' },
      {
        id: 'mcp',
        ts: '2026-01-01T00:00:00.050Z',
        runId: 'run-1',
        kind: 'tool',
        stage: 'tool:mcp',
        tool: 'mcp',
        name: 'lookup',
        toolUseId: 'mcp-1',
        isMcp: true,
        mcpServer: 'docs',
        mcpAction: 'lookup',
        mcpTool: 'lookup'
      },
      { id: 'mcp-result', ts: '2026-01-01T00:00:00.060Z', runId: 'run-1', kind: 'tool', stage: 'tool_result', toolUseId: 'mcp-1' },
      {
        id: 'edit',
        ts: '2026-01-01T00:00:00.070Z',
        runId: 'run-1',
        kind: 'tool',
        stage: 'tool:Edit',
        tool: 'Edit',
        name: 'Edit',
        toolUseId: 'edit-1',
        fileOp: 'edit',
        filePath: '/repo/src/b.ts'
      },
      { id: 'edit-result', ts: '2026-01-01T00:00:00.080Z', runId: 'run-1', kind: 'tool', stage: 'tool_result', toolUseId: 'edit-1' },
      { id: 'hook-start', ts: '2026-01-01T00:00:00.090Z', runId: 'run-1', kind: 'hook', stage: 'hook_started', hookId: 'hook-1', hookEvent: 'PostToolUse', hookName: 'command', hookOutcome: 'started' },
      { id: 'hook-end', ts: '2026-01-01T00:00:00.100Z', runId: 'run-1', kind: 'hook', stage: 'hook_response', hookId: 'hook-1', hookEvent: 'PostToolUse', hookName: 'command', hookOutcome: 'success' }
    ]

    const logical = logicalCallEventsForTurn(events)
    const calls = aggregateCalls(logical)
    const hooks = aggregateHooks(events)
    const files = aggregateFiles(events)
    const segments = aggregateSegments(logical)

    expect(calls).toMatchObject({
      totalCalls: 5,
      ordinaryToolTotal: 2,
      mcpTotal: 1,
      skillTotal: 1,
      agentTotal: 1
    })
    expect(hooks).toMatchObject({
      logicalRuns: 1,
      rawEvents: 2
    })
    expect([...files.structured].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: '/repo/src/a.ts', read: 1, inferredRead: 1, write: 0, edit: 0 },
      { path: '/repo/src/b.ts', read: 0, inferredRead: 0, write: 0, edit: 1 }
    ])
    expect(segments).toEqual([
      { skill: '（无 skill）', tools: 1, agents: 0, reads: 0, writes: 0, errors: 0 },
      { skill: 'audit', tools: 2, agents: 1, reads: 0, writes: 1, errors: 0 }
    ])
  })
})
