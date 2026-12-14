import { createHash } from 'node:crypto'
import { ORCHESTRATION_SERVER_NAME, type OrchestrationInjection } from './orchestration-injection'
import type { AuthorizedMcpExecution } from './types'

/**
 * W32-B: OpenCode reads its MCP servers once, at server start, so the session endpoint
 * is written into the same 0600 config and the pool keeps one server per session.
 */
export function openCodeServerFingerprint(
  mcpExecution: AuthorizedMcpExecution | undefined,
  orchestration?: OrchestrationInjection
): string {
  const base = mcpExecution?.fingerprint ?? 'none'
  return orchestration ? `${base}\u0000${createHash('sha256').update(orchestration.credential).digest('hex')}` : base
}

const executionOrchestrations = new WeakMap<AuthorizedMcpExecution, OrchestrationInjection>()

export function orchestrationForExecution(
  mcpExecution: AuthorizedMcpExecution | undefined
): OrchestrationInjection | undefined {
  return mcpExecution ? executionOrchestrations.get(mcpExecution) : undefined
}

/** Folds the session endpoint in as one more authorized target, so the config writer stays generic. */
export function withSessionEndpoint(
  cwd: string,
  mcpExecution: AuthorizedMcpExecution | undefined,
  orchestration?: OrchestrationInjection
): AuthorizedMcpExecution | undefined {
  if (!orchestration) return mcpExecution
  const fragment = orchestration.configFragment().mcp as Record<string, Record<string, unknown>>
  const base = mcpExecution ?? { cwd, fingerprint: 'none', targets: [], env: {} }
  const merged: AuthorizedMcpExecution = {
    ...base,
    fingerprint: openCodeServerFingerprint(mcpExecution, orchestration),
    targets: [
      ...base.targets,
      { targetId: ORCHESTRATION_SERVER_NAME, name: ORCHESTRATION_SERVER_NAME, enabled: true, config: fragment[ORCHESTRATION_SERVER_NAME] }
    ]
  }
  executionOrchestrations.set(merged, orchestration)
  return merged
}
