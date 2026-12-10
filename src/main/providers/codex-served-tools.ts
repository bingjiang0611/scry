import { HISTORY_READER_SERVER, HISTORY_READER_TOOL } from '../conversation-history-reader'
import type { McpLiveStatus } from '../../shared/trace'
import type { CodexAppServerClient } from './codex-app-server'
import { codexMcpStatus } from './codex-protocol'
import { ORCHESTRATION_SERVER_NAME } from './orchestration-injection'

/**
 * History is part of the input, so a Codex thread that cannot serve the tools must not
 * receive the prompt. With a session injection every tool comes from the base endpoint
 * under one server name; the legacy reader is checked for its exact tool instead.
 */
export function assertCodexToolsServed(statuses: readonly McpLiveStatus[], sessionTools: boolean): void {
  const name = sessionTools ? ORCHESTRATION_SERVER_NAME : HISTORY_READER_SERVER
  const served = statuses.find((server) => server.name === name)
  // A session server that lists no tool at all is as unusable as a missing one: delivery
  // would carry the prompt without the history the input depends on.
  const noTools = sessionTools ? !served?.toolNames?.length : !served?.toolNames?.includes(HISTORY_READER_TOOL)
  if (!served || served.status === 'failed' || served.status === 'needs-auth' || noTools) {
    throw new Error(sessionTools ? 'Codex 未确认会话工具可用，输入未投递' : 'Codex 未确认历史检索工具可用，输入未投递')
  }
}

/** Lists the thread's servers once and refuses the turn when the session tools are missing. */
export async function verifyCodexTools(
  appServer: CodexAppServerClient,
  threadId: string,
  sessionTools: boolean
): Promise<void> {
  const statuses = codexMcpStatus(await appServer.request('mcpServerStatus/list', { threadId, detail: 'full' }))
  assertCodexToolsServed(statuses, sessionTools)
}
