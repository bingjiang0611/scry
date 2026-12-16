import { expect, it } from 'vitest'
import type { TraceEvent } from '@shared/trace'
import { mergeToolResults } from './ChatTurnShared'

const tool = {
  id: 'tool-call', ts: '2026-01-01T00:00:00.000Z', runId: 'run-1', kind: 'tool', stage: 'tool_use',
  toolUseId: 'call-1', tool: 'Bash'
} as TraceEvent
const progress = {
  id: 'progress-1', ts: '2026-01-01T00:00:01.000Z', runId: 'run-1', kind: 'tool', stage: 'tool_progress',
  toolUseId: 'call-1', text: 'partial output',
  runtimeMetadata: { partial: true, replacesToolResult: true }
} as TraceEvent
const result = {
  id: 'result-1', ts: '2026-01-01T00:00:02.000Z', runId: 'run-1', kind: 'tool', stage: 'tool_result',
  toolUseId: 'call-1', text: 'final output'
} as TraceEvent

it('shows the latest partial output in the existing tool card without a duplicate row', () => {
  const merged = mergeToolResults([tool, progress])
  expect(merged).toHaveLength(1)
  expect(merged[0].output).toBe('partial output')
  expect(merged[0].runtimeMetadata).toMatchObject({ partial: true, replacesToolResult: true })
})

it('lets the final tool result replace partial output', () => {
  const merged = mergeToolResults([tool, progress, result])
  expect(merged).toHaveLength(1)
  expect(merged[0].output).toBe('final output')
  expect(merged[0].runtimeMetadata?.partial).toBeUndefined()
})

it('does not attach progress to a different tool call', () => {
  const merged = mergeToolResults([{ ...tool, toolUseId: 'call-2' }, progress])
  expect(merged).toHaveLength(1)
  expect(merged[0].output).toBeUndefined()
})
