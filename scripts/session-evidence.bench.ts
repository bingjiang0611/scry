import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { bench, describe } from 'vitest'
import { mergeSessionTurns } from '../src/main/session-history'
import { useOverviewPanelModel } from '../src/renderer/components/overview-panel-model'
import { buildSessionReport } from '../src/renderer/format-session-report'
import type { Turn } from '../src/renderer/format-types'
import type { TraceEvent } from '../src/shared/trace'

const options = { time: 0, iterations: 9, warmupTime: 0, warmupIterations: 2 }

function Overview({ turns }: { turns: Turn[] }) {
  const { structured, coverage } = useOverviewPanelModel({ turns, busy: false })
  if (structured.length !== turns.length * 11 || coverage.written !== turns.length * 10 ||
      coverage.inferredReadBefore !== turns.length * 8 || coverage.blind.length !== turns.length * 2) {
    throw new Error('Incomplete overview')
  }
  return null
}

describe('session overview with Bash reads and structured edits', () => {
  for (const count of [1, 10, 100]) {
    const turns: Turn[] = Array.from({ length: count }, (_, index) => {
      const runId = `run-${index}`
      const base = { runId, ts: new Date(index * 1000).toISOString(), kind: 'tool' as const }
      const paths = Array.from({ length: 10 }, (_, file) => `src/module-${index}/file-${file}.ts`)
      const command = `cat ${paths.slice(0, 8).join(' ')} docs/extra-${index}.md`
      return {
        runId, userText: `Update module ${index}`, done: true,
        items: [
          { ...base, id: runId, stage: 'tool:Bash', tool: 'Bash', toolUseId: runId, input: { cwd: '/repo', command } },
          { ...base, id: `result-${index}`, stage: 'tool_result', toolUseId: runId },
          ...paths.map((path): TraceEvent => ({
            ...base, id: path, stage: 'file:edit', tool: 'FileOp', fileOp: 'edit', filePath: `/repo/${path}`
          }))
        ]
      }
    })
    bench(`project overview for ${count * 10} edits`, () => {
      renderToStaticMarkup(createElement(Overview, { turns }))
    }, options)
    bench(`build report for ${count * 10} edits`, () => {
      const report = buildSessionReport(turns)
      if (!report.includes(`先读 ${count * 8}/${count * 10}`)) throw new Error('Incomplete file coverage')
    }, options)
  }
})

describe('session history with different hook IDs in transcript and archive', () => {
  for (const count of [20, 200, 2000]) {
    const userText = 'Run checks'
    const hooks = (source: string, offset: number): TraceEvent[] => Array.from({ length: count }, (_, i) => ({
      id: `${source}-${i}`, runId: source, ts: new Date(i * 1000 + offset).toISOString(),
      kind: 'hook', stage: 'hook_response', hookName: 'PostToolUse:Bash', hookId: `${source}-${i}`,
      ...(offset ? { text: `checked ${i}` } : {})
    }))
    const transcript = [{ userText, items: hooks('toolu', 1) }]
    const turns = [{ runId: 'run', userText, items: hooks('runtime', 0), done: true, ts: 0 }]
    bench(`merge ${count} hook pairs`, () => {
      const [turn] = mergeSessionTurns(transcript, { version: 2, cwd: '/repo', sessionId: 'bench', turns })
      if (turn.items.length !== count || turn.items.at(-1)?.text !== `checked ${count - 1}`) {
        throw new Error('Incomplete hook reconciliation')
      }
    }, options)
  }
})
