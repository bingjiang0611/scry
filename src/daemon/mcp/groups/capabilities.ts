import type { ProviderId } from '../../../shared/provider'
import { SESSION_MESSAGING_LIMITS } from '../../../shared/session-messaging-limits'
import {
  defaultToolGroupRegistry,
  type McpToolDefinition,
  type ToolCallContext,
  type ToolGroup,
  type ToolResult
} from '../tool-group'
import { toolText } from './tool-result'

export const CAPABILITIES_GROUP_ID = 'capabilities'
export const CAPABILITIES_GROUP_SCHEMA_VERSION = 1

export interface CapabilitiesGroupDeps {
  /** Whether the orchestration core answers at all; a missing base must not fail a run. */
  orchestration: () => { available: boolean; reason?: string }
  /** The groups this endpoint actually serves. Defaults to the daemon-wide registry. */
  groups?: () => readonly ToolGroup[]
}

const capabilitiesTool: McpToolDefinition = {
  name: 'scry_capabilities',
  description:
    'Report what this scry_mcp endpoint can do for the calling session: the tool groups this Provider may use, their schema versions, limits and availability, plus the fixed cross-session limits. Read-only.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
}

export function createCapabilitiesToolGroup(deps: CapabilitiesGroupDeps): ToolGroup {
  return {
    id: CAPABILITIES_GROUP_ID,
    schemaVersion: CAPABILITIES_GROUP_SCHEMA_VERSION,
    access: 'read',
    tools: [capabilitiesTool],
    limits: { perRun: 60, perMinute: 30, maxConcurrent: 4, timeoutMs: 5_000 },
    providers: {},
    async handle(call: ToolCallContext): Promise<ToolResult> {
      if (call.tool !== 'scry_capabilities') {
        return { content: [{ type: 'text', text: JSON.stringify({ code: 'invalid_request', message: `unknown tool: ${call.tool}` }) }], isError: true }
      }
      const providerId = call.caller.providerId
      const exposed = (deps.groups ?? (() => defaultToolGroupRegistry.list()))()
      const groups = exposed.filter(group => !call.granted || call.granted.includes(group.id)).map((group) => ({
        id: group.id,
        schemaVersion: group.schemaVersion,
        access: group.access,
        tools: group.tools.map((tool) => tool.name),
        limits: group.limits,
        available: group.providers[providerId as ProviderId] !== 'unavailable'
      }))
      return toolText({
        server: 'scry_mcp',
        schemaVersion: CAPABILITIES_GROUP_SCHEMA_VERSION,
        provider: providerId,
        groups,
        sessionMessagingLimits: SESSION_MESSAGING_LIMITS,
        orchestration: deps.orchestration()
      })
    }
  }
}
