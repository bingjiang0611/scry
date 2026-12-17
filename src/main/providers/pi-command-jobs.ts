import { record, type JsonRecord } from './pi-shared'
import type { PiTaskRecord } from './pi-task-state'

const JOB_ID = /^job[1-9]\d{0,14}$/
const FINISHED = /^(job[1-9]\d{0,14}) (exited (-?\d{1,10}|null)|failed|killed) · (\d+s|\d+m\d+s|\d+h\d+m)$/
const PROGRAM = /^\s*(?:[\w./-]+\/)?(bash|sh|zsh|node|npm|pnpm|yarn|bun|git|gh|python3?|cargo|go|java|make|cmake|xcodebuild|ssh|scp|rsync|curl|docker|sleep)(?:\s|$)/

// pi-background owns a process-local namespace. Its jobs are absent from every subagent snapshot.
export class PiCommandJobs {
  readonly rows = new Map<string, PiTaskRecord>()
  readonly #programs = new Map<string, string>()

  observe(event: JsonRecord, runId: string | undefined, at: number): PiTaskRecord | undefined {
    if (event.type === 'message_end') return this.finish(record(event.message), at)
    if (event.type === 'agent_settled') this.#programs.clear()
    if (event.toolName !== 'job_start' || typeof event.toolCallId !== 'string' || !event.toolCallId) return
    const call = event.toolCallId
    if (event.type === 'tool_execution_start') {
      const command = record(event.args).command
      const program = typeof command === 'string' && PROGRAM.exec(command.slice(0, 256))
      if (program) this.#programs.set(call, program[1])
      return
    }
    if (event.type !== 'tool_execution_end') return
    const program = this.#programs.get(call)
    this.#programs.delete(call)
    const result = record(event.result)
    const { id, log } = record(result.details)
    if (!runId || event.isError || result.isError || typeof id !== 'string' || !JOB_ID.test(id) ||
        typeof log !== 'string' || !log || this.rows.has(id)) return
    const row: PiTaskRecord = {
      runId: id, startedRunId: runId, attemptId: `job:${call}`, toolCallId: call, kind: 'command',
      label: program ? `${id} · ${program}` : id, state: 'running', source: 'tool', evidence: 'confirmed',
      canStop: false, canInspect: false, observedAt: at, lastEvidenceAt: at, revision: 0, missingSnapshots: 0
    }
    this.rows.set(id, row)
    return row
  }

  private finish(message: JsonRecord, at: number): PiTaskRecord | undefined {
    if (message.role !== 'custom' || message.customType !== 'background-job') return
    const { headline, error } = record(message.details)
    if (typeof headline !== 'string' || headline.length > 96 || typeof error !== 'boolean') return
    const match = FINISHED.exec(headline)
    if (!match) return
    const [, id, status, code, elapsed] = match
    const row = this.rows.get(id)
    if (!row || row.state !== 'running') return
    const exitCode = code && code !== 'null' ? Number(code) : undefined
    row.state = status === 'killed' ? 'stopped' : exitCode === 0 && !error ? 'complete' : 'failed'
    row.elapsed = elapsed
    row.exitCode = exitCode
    row.lastEvidenceAt = at
    row.source = 'event'
    return row
  }
}
