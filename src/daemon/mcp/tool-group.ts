import type { ProviderId } from '../../shared/provider'
import type { AgentCallerIdentity as SharedAgentCallerIdentity, ToolGroupId } from '../../shared/session-messaging'

/**
 * The base MCP server's tool-group contract (design §9). A new tool group is one
 * module that calls `registerToolGroup`; injection, credentials and the endpoint
 * never learn about the group. Groups do not see credentials (the endpoint has
 * already authenticated and resolved the run), do not write the database, and do
 * not branch on the Provider.
 */

export type { ToolGroupId }

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations?: Record<string, unknown>
}

export interface ToolResult {
  content: ReadonlyArray<{ type: 'text'; text: string }>
  isError?: boolean
}

export interface ToolGroupLimits {
  /** Calls one caller run may make in this group. */
  perRun: number
  /** Calls one caller run may make in this group per minute. */
  perMinute: number
  /** Concurrent calls the group accepts across all callers. */
  maxConcurrent: number
  /** Wall clock allowed for one handler call before the endpoint answers a timeout. */
  timeoutMs: number
}

/**
 * Who the endpoint resolved the calling credential to. The identity itself is A's shared type;
 * the endpoint adds the Provider it resolved, because a credential names one Provider session.
 */
export type AgentCallerIdentity = SharedAgentCallerIdentity & { providerId: ProviderId; appSessionKey?: string }

export interface ToolCallContext {
  caller: AgentCallerIdentity
  granted?: readonly ToolGroupId[]
  group: ToolGroupId
  /** Which of the group's own tools this call is; the endpoint resolved it from the request. */
  tool: string
  args: unknown
  seq: number
  /** Aborted when the MCP request is interrupted or the call budget expires. */
  signal?: AbortSignal
}

export interface ToolGroup {
  id: ToolGroupId
  /** Version of this group's tool schemas, echoed in `tools/list` `_meta`. */
  schemaVersion: number
  access: 'read' | 'write'
  tools: readonly McpToolDefinition[]
  limits: ToolGroupLimits
  providers: Readonly<Partial<Record<ProviderId, 'available' | 'unavailable'>>>
  handle(call: ToolCallContext): Promise<ToolResult>
}

export interface ToolGroupRegistry {
  register(group: ToolGroup): void
  get(id: ToolGroupId): ToolGroup | undefined
  list(): readonly ToolGroup[]
  for(input: { granted: readonly ToolGroupId[]; providerId: ProviderId }): readonly ToolGroup[]
}

const TOOL_NAME = /^scry_[a-z0-9_]+$/

function assertGroup(group: ToolGroup, exposed: ReadonlyMap<string, ToolGroupId>): void {
  if (typeof group.id !== 'string' || group.id === '') throw new Error('A tool group needs a non-empty id')
  if (!Number.isSafeInteger(group.schemaVersion) || group.schemaVersion < 1) {
    throw new Error(`Tool group ${group.id} needs a positive integer schemaVersion`)
  }
  if (group.access !== 'read' && group.access !== 'write') throw new Error(`Tool group ${group.id} needs access read|write`)
  if (typeof group.handle !== 'function') throw new Error(`Tool group ${group.id} needs a handle function`)
  if (!Array.isArray(group.tools) || group.tools.length === 0) throw new Error(`Tool group ${group.id} exposes no tools`)
  const names = new Set<string>()
  for (const tool of group.tools) {
    if (!TOOL_NAME.test(tool.name)) throw new Error(`Tool ${tool.name} must be a scry_ name`)
    if (names.has(tool.name)) throw new Error(`Duplicate tool ${tool.name} in group ${group.id}`)
    names.add(tool.name)
    if (!tool.inputSchema || typeof tool.inputSchema !== 'object') throw new Error(`Tool ${tool.name} needs an inputSchema object`)
    const owner = exposed.get(tool.name)
    if (owner !== undefined) throw new Error(`Tool ${tool.name} is already exposed by group ${owner}`)
  }
  const limits = group.limits
  if (!limits || typeof limits !== 'object') throw new Error(`Tool group ${group.id} needs limits`)
  for (const key of ['perRun', 'perMinute', 'maxConcurrent', 'timeoutMs'] as const) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1) throw new Error(`Tool group ${group.id} needs a positive ${key}`)
  }
  if (group.providers && typeof group.providers !== 'object') throw new Error(`Tool group ${group.id} providers must be an object`)
  for (const [providerId, state] of Object.entries(group.providers ?? {})) {
    if (state !== 'available' && state !== 'unavailable') {
      throw new Error(`Tool group ${group.id} has an unknown provider state for ${providerId}`)
    }
  }
}

export function createToolGroupRegistry(): ToolGroupRegistry {
  const groups: ToolGroup[] = []
  const byId = new Map<ToolGroupId, ToolGroup>()
  const toolOwner = new Map<string, ToolGroupId>()

  return {
    register(group) {
      if (byId.has(group.id)) throw new Error(`Tool group ${group.id} is already registered`)
      assertGroup(group, toolOwner)
      byId.set(group.id, group)
      for (const tool of group.tools) toolOwner.set(tool.name, group.id)
      groups.push(group)
    },
    get: (id) => byId.get(id),
    list: () => groups.slice(),
    for({ granted, providerId }) {
      const wanted = new Set(granted)
      return groups.filter((group) => wanted.has(group.id) && group.providers[providerId] !== 'unavailable')
    }
  }
}

/** The registry the daemon endpoint serves from. */
export const defaultToolGroupRegistry = createToolGroupRegistry()

export function registerToolGroup(group: ToolGroup): void {
  defaultToolGroupRegistry.register(group)
}

export function toolGroupsFor(input: {
  granted: readonly ToolGroupId[]
  providerId: ProviderId
}): readonly ToolGroup[] {
  return defaultToolGroupRegistry.for(input)
}
