import type { ProviderId } from '../../shared/provider'
import type { AgentCallerIdentity, ToolGroupId } from '../../shared/session-messaging'

/**
 * P6 §9/§3.4: a tool group is the only extension unit of the daemon MCP base. Adding a group adds
 * one module; the endpoint, the credential handling and the injection code stay untouched.
 *
 * A group never sees a credential (the base authenticated the call and resolved the run), never
 * writes the database (writes are orchestration commands submitted by the owner of that state) and
 * never branches on the provider (provider differences are solved in the injection layer).
 */
export interface McpToolAnnotations {
  readOnlyHint: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface McpToolDefinition {
  name: string
  description: string
  inputSchema: Readonly<Record<string, unknown>>
  annotations?: Readonly<McpToolAnnotations>
}

export interface ToolTextContent {
  readonly type: 'text'
  readonly text: string
}

export interface ToolResult {
  readonly content: readonly ToolTextContent[]
  readonly isError?: boolean
}

export interface ToolGroupLimits {
  /** Calls one caller run may make into this group. */
  perRun: number
  /** Calls per minute across all runs. */
  perMinute: number
  /** Calls the group handles at the same time. */
  maxConcurrent: number
  /** Tool budget for one call; the base request timeout sits above it. */
  timeoutMs: number
}

export interface ToolCallContext {
  caller: AgentCallerIdentity
  group: ToolGroupId
  /** Which of the group's own tools this call is; §3.4 omitted it, but a group with five tools cannot route without it. */
  tool: string
  /** §3.4 omitted the provider too; the base resolved it with the credential, and capabilities reports it. */
  providerId: ProviderId
  args: unknown
  /** Monotonic sequence of the orchestration commit this call reads at. */
  seq: number
}

export interface ToolGroup {
  id: ToolGroupId
  schemaVersion: number
  access: 'read' | 'write'
  tools: readonly McpToolDefinition[]
  limits: ToolGroupLimits
  providers: Readonly<Partial<Record<ProviderId, 'available' | 'unavailable'>>>
  handle(call: ToolCallContext): Promise<ToolResult>
}

const registered = new Map<ToolGroupId, ToolGroup>()

/** Registering the same id twice replaces it, so a test can install its own group. */
export function registerToolGroup(group: ToolGroup): void {
  registered.set(group.id, group)
}

export function unregisterToolGroup(id: ToolGroupId): void {
  registered.delete(id)
}

export function toolGroupById(id: ToolGroupId): ToolGroup | undefined {
  return registered.get(id)
}

export function registeredToolGroups(): readonly ToolGroup[] {
  return [...registered.values()]
}

/**
 * `tools/list` and `tools/call` both start here: a group is usable when the caller's credential was
 * granted it and the provider is not explicitly unavailable for it.
 */
export function toolGroupsFor(input: {
  granted: readonly ToolGroupId[]
  providerId: ProviderId
}): readonly ToolGroup[] {
  const granted = new Set(input.granted)
  return [...registered.values()].filter(
    (group) => granted.has(group.id) && group.providers[input.providerId] !== 'unavailable'
  )
}

export function toolText(value: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value) }] }
}

/** Errors travel as a fixed `code` plus a human sentence, never as a bare stack message. */
export function toolError(code: string, message: string, extra: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify({ code, message, ...extra }) }], isError: true }
}
