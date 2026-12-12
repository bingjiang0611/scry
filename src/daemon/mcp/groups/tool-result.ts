import type { ToolResult } from '../tool-group'

/**
 * The two result shapes a group returns. They live next to the groups instead of in the contract
 * module so B's endpoint and registry stay free of tool-facing helpers.
 */
export function toolText(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

/** Errors travel as a fixed `code` plus a human sentence, never as a bare stack message. */
export function toolError(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ code, message, ...extra }) }], isError: true }
}
