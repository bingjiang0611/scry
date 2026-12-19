import type { Turn } from '../../src/renderer/format-types'
import type { TraceEvent } from '../../src/shared/trace'

export function sessionEvidenceTurns(count: number): Turn[] {
  return Array.from({ length: count }, (_, index) => {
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
}
