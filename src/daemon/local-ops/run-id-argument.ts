const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/**
 * The daemon gate forwards the renderer's own arguments, so a channel that takes one run id delivers
 * that id as the argument itself. Callers inside the host pass `{ runId }`; both arrive here.
 */
export function readRunIdArgument(input: unknown): string {
  const value = typeof input === 'string' ? input : (input as { runId?: unknown } | null)?.runId
  if (typeof value !== 'string' || !RUN_ID.test(value)) throw new Error('invalid_run_id')
  return value
}
