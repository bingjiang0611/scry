import { record, type JsonRecord } from './pi-shared'
import type { PiTaskRecord, PiTaskSource } from './pi-task-state'

// pi-background owns a process-local namespace (`job1`, `job2`, ...), so a bare id is not a
// cross-process identity. Every row is keyed by the launch receipt's toolCallId; terminal
// evidence only resolves a launch recorded by this same Pi process.
const JOB_ID = /^job[1-9]\d{0,14}$/
const STRUCTURED_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const FINISHED = /^(job[1-9]\d{0,14}) (exited (-?\d{1,10}|null)|failed|killed) · (\d+s|\d+m\d+s|\d+h\d+m)$/
const NOTICE_JOB = /^(job[1-9]\d{0,14})(?![\w.:-])/
const PROGRAM = /^\s*(?:[\w./-]+\/)?(bash|sh|zsh|node|npm|pnpm|yarn|bun|git|gh|python3?|cargo|go|java|make|cmake|xcodebuild|ssh|scp|rsync|curl|docker|sleep)(?:\s|$)/
const JOB_STATES = new Set(['running', 'exited', 'failed', 'killed'])
const TERMINAL_JOB_STATES = new Set(['complete', 'failed', 'stopped', 'rejected'])

function text(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : ''
}

function normalizeToolCallId(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim() : ''
}

interface StructuredJob {
  id: string
  state: 'running' | 'exited' | 'failed' | 'killed'
  exitCode?: number
  elapsed?: string
}

/** Rotom's structured job receipt. Unrecognized shapes prove nothing and are ignored. */
function parseStructuredJob(value: unknown): StructuredJob | undefined {
  const job = record(value)
  const id = text(job.id, 64)
  if (!id || !STRUCTURED_ID.test(id)) return undefined
  const state = text(job.state, 16)
  if (!JOB_STATES.has(state)) return undefined
  const exitCode = typeof job.exitCode === 'number' && Number.isInteger(job.exitCode) && Math.abs(job.exitCode) <= 255
    ? job.exitCode : undefined
  const rawElapsed = typeof job.elapsed === 'number' && Number.isFinite(job.elapsed) && job.elapsed >= 0
    ? String(job.elapsed)
    : text(job.elapsed, 32)
  return {
    id,
    state: state as StructuredJob['state'],
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(rawElapsed ? { elapsed: rawElapsed } : {})
  }
}

function stateFor(job: StructuredJob): PiTaskRecord['state'] {
  if (job.state === 'running') return 'running'
  if (job.state === 'killed') return 'stopped'
  if (job.state === 'failed') return 'failed'
  // An exited receipt without a trustworthy exit code proves neither success nor failure.
  if (job.exitCode === undefined) return 'unknown'
  return job.exitCode === 0 ? 'complete' : 'failed'
}

export class PiCommandJobs {
  readonly #rows = new Map<string, PiTaskRecord>()
  readonly #programs = new Map<string, string>()

  all(): PiTaskRecord[] {
    return [...this.#rows.values()]
  }

  find(runId: string, attemptId?: string): PiTaskRecord | undefined {
    if (attemptId) return this.#rows.get(attemptId)?.runId === runId ? this.#rows.get(attemptId) : undefined
    return [...this.#rows.values()].filter((row) => row.runId === runId)
      .sort((left, right) => right.observedAt - left.observedAt)[0]
  }

  observe(event: JsonRecord, runId: string | undefined, at: number): PiTaskRecord | undefined {
    if (event.type === 'message_end') return this.finish(record(event.message), at)
    if (event.type === 'agent_settled') this.#programs.clear()
    const toolName = typeof event.toolName === 'string' ? event.toolName.toLowerCase() : ''
    const call = normalizeToolCallId(event.toolCallId)
    if (!call) return
    if (event.type === 'tool_execution_start') {
      // Explicit job_start and bash auto-background both start from a real tool call.
      if (toolName !== 'job_start' && toolName !== 'bash') return
      const command = record(event.args).command
      const program = typeof command === 'string' && PROGRAM.exec(command.slice(0, 256))
      if (program) this.#programs.set(call, program[1])
      return
    }
    if (event.type !== 'tool_execution_end') return
    const program = this.#programs.get(call)
    this.#programs.delete(call)
    const result = record(event.result)
    const details = record(result.details)
    if (event.isError || result.isError) return
    const structured = parseStructuredJob(details.job)
    if (structured) {
      if (toolName !== 'job_start' && toolName !== 'bash') return
      return this.track(structured, call, runId, program, at, 'tool')
    }
    // Legacy pi-background receipt: an explicit job_start result with both id and log.
    if (toolName !== 'job_start' || !runId) return
    const id = details.id
    const log = details.log
    if (typeof id !== 'string' || !JOB_ID.test(id) || typeof log !== 'string' || !log) return
    return this.track({ id, state: 'running' }, call, runId, program, at, 'tool')
  }

  private track(job: StructuredJob, call: string, runId: string | undefined, program: string | undefined, at: number, source: PiTaskSource): PiTaskRecord | undefined {
    const attemptId = `job:${call}`
    const existing = this.#rows.get(attemptId)
    const state = stateFor(job)
    if (existing) {
      if (existing.runId !== job.id) return undefined
      // Duplicate confirmed receipts keep the same state; an unconfirmed row is restored below.
      // A terminal attempt never reopens.
      if (existing.evidence === 'confirmed' && existing.state === state &&
          existing.exitCode === job.exitCode && existing.elapsed === job.elapsed) return undefined
      if (TERMINAL_JOB_STATES.has(existing.state)) {
        // A later receipt for the same attempt may only fill missing metadata on the same
        // terminal outcome; it never reopens or overwrites the recorded result.
        if (state !== existing.state) return undefined
        let enriched = false
        if (existing.exitCode === undefined && job.exitCode !== undefined) {
          existing.exitCode = job.exitCode
          enriched = true
        }
        if (existing.elapsed === undefined && job.elapsed) {
          existing.elapsed = job.elapsed
          enriched = true
        }
        if (!enriched) return undefined
        existing.lastEvidenceAt = at
        existing.source = source
        existing.evidence = 'confirmed'
        return existing
      }
      // An exited attempt with an unknown result stays inactive; a late running receipt cannot reopen it.
      if (existing.state === 'unknown' && state === 'running') return undefined
      existing.state = state
      if (job.exitCode !== undefined) existing.exitCode = job.exitCode
      if (job.elapsed) existing.elapsed = job.elapsed
      existing.lastEvidenceAt = at
      existing.source = source
      existing.evidence = 'confirmed'
      return existing
    }
    const row: PiTaskRecord = {
      runId: job.id, ...(runId ? { startedRunId: runId } : {}), attemptId, toolCallId: call, kind: 'command',
      label: program ? `${job.id} · ${program}` : job.id, state, source, evidence: 'confirmed',
      canStop: false, canInspect: false, observedAt: at, lastEvidenceAt: at, revision: 0, missingSnapshots: 0,
      ...(job.elapsed ? { elapsed: job.elapsed } : {}),
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {})
    }
    this.#rows.set(attemptId, row)
    return row
  }

  private finish(message: JsonRecord, at: number): PiTaskRecord | undefined {
    if (message.role !== 'custom' || message.customType !== 'background-job') return
    const details = record(message.details)
    const structured = parseStructuredJob(details.job)
    if (structured) {
      const toolCallId = normalizeToolCallId(details.toolCallId)
      const candidateAttempt = toolCallId ? `job:${toolCallId}` : undefined
      const rows = candidateAttempt
        ? [this.#rows.get(candidateAttempt)].filter((row): row is PiTaskRecord => Boolean(row))
        : [...this.#rows.values()].filter((row) => row.runId === structured.id)
      // A receipt that names several launches (or none of ours) cannot be attributed safely, even
      // when only one of them is still active: the late receipt may belong to the finished one.
      const target = rows.length === 1 ? rows[0] : undefined
      if (!target || target.runId !== structured.id) return
      return this.track(structured, target.toolCallId ?? target.attemptId.slice('job:'.length), target.startedRunId, undefined, at, 'event')
    }
    // Legacy background-job headline. Missing or malformed fields stay an evidence gap.
    const { headline, error } = details
    if (typeof headline !== 'string' || headline.length > 96 || typeof error !== 'boolean') return
    const normalized = headline.trim()
    const match = FINISHED.exec(normalized)
    const referenced = NOTICE_JOB.exec(normalized)
    if (!match) {
      // A legacy notification that names a tracked job but lacks trusted exit fields proves no
      // terminal. Keep the state, but show insufficient observation instead of pinning forever.
      if (!referenced) return
      const rows = [...this.#rows.values()].filter((row) => row.runId === referenced[1])
      const row = rows.length === 1 ? rows[0] : undefined
      if (!row || row.state !== 'running' || row.evidence === 'unconfirmed') return
      row.evidence = 'unconfirmed'
      row.lastEvidenceAt = at
      return row
    }
    const [, id, status, code, elapsed] = match
    const rows = [...this.#rows.values()].filter((row) => row.runId === id)
    const row = rows.length === 1 ? rows[0] : undefined
    if (!row || ['complete', 'failed', 'stopped', 'rejected'].includes(row.state)) return
    const exitCode = code && code !== 'null' ? Number(code) : undefined
    row.state = status === 'killed' ? 'stopped'
      : status === 'failed' ? 'failed'
      : exitCode === undefined ? 'unknown'
      : exitCode === 0 && !error ? 'complete' : 'failed'
    row.elapsed = elapsed
    if (exitCode !== undefined) row.exitCode = exitCode
    row.evidence = 'confirmed'
    row.lastEvidenceAt = at
    row.source = 'event'
    return row
  }
}
