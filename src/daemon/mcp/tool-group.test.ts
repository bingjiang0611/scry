import { describe, expect, it, vi } from 'vitest'
import {
  createToolGroupRegistry,
  type ToolGroup,
  type ToolGroupLimits
} from './tool-group'

const limits: ToolGroupLimits = { perRun: 20, perMinute: 6, maxConcurrent: 1, timeoutMs: 35_000 }

function group(overrides: Partial<ToolGroup> = {}): ToolGroup {
  return {
    id: 'session',
    schemaVersion: 1,
    access: 'read',
    tools: [{
      name: 'scry_session_list',
      description: 'List sessions',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} }
    }],
    limits,
    providers: {},
    handle: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    ...overrides
  }
}

describe('tool group registry', () => {
  it('serves a group only when it is granted to the caller', () => {
    const registry = createToolGroupRegistry()
    registry.register(group())

    expect(registry.for({ granted: ['session'], providerId: 'codex' }).map((item) => item.id)).toEqual(['session'])
    expect(registry.for({ granted: [], providerId: 'codex' })).toEqual([])
    expect(registry.for({ granted: ['capabilities'], providerId: 'codex' })).toEqual([])
  })

  it('keeps a granted group out when its provider record says unavailable', () => {
    const registry = createToolGroupRegistry()
    registry.register(group({ providers: { codex: 'unavailable', pi: 'available' } }))

    expect(registry.for({ granted: ['session'], providerId: 'codex' })).toEqual([])
    expect(registry.for({ granted: ['session'], providerId: 'pi' }).map((item) => item.id)).toEqual(['session'])
    expect(registry.for({ granted: ['session'], providerId: 'qoder' }).map((item) => item.id)).toEqual(['session'])
  })

  it('returns groups in registration order so tools/list is stable', () => {
    const registry = createToolGroupRegistry()
    registry.register(group({ id: 'history.read', tools: [{ name: 'scry_thread_read', description: 'Read', inputSchema: { type: 'object' } }] }))
    registry.register(group({ id: 'capabilities', tools: [{ name: 'scry_capabilities', description: 'Capabilities', inputSchema: { type: 'object' } }] }))

    expect(registry.for({ granted: ['capabilities', 'history.read'], providerId: 'pi' }).map((item) => item.id))
      .toEqual(['history.read', 'capabilities'])
  })

  it('rejects a duplicate group id instead of replacing the first registration', () => {
    const registry = createToolGroupRegistry()
    registry.register(group())
    expect(() => registry.register(group({ schemaVersion: 2 }))).toThrow(/already registered/)
    expect(registry.get('session')?.schemaVersion).toBe(1)
  })

  it('rejects a group whose tools are not namespaced or collide', () => {
    const registry = createToolGroupRegistry()
    expect(() => registry.register(group({ tools: [{ name: 'list', description: 'x', inputSchema: { type: 'object' } }] })))
      .toThrow(/scry_/)
    expect(() => registry.register(group({
      tools: [
        { name: 'scry_session_list', description: 'x', inputSchema: { type: 'object' } },
        { name: 'scry_session_list', description: 'y', inputSchema: { type: 'object' } }
      ]
    }))).toThrow(/duplicate tool/i)
  })

  it('rejects a group without limits, tools or a positive schema version', () => {
    const registry = createToolGroupRegistry()
    expect(() => registry.register(group({ tools: [] }))).toThrow(/tools/)
    expect(() => registry.register(group({ schemaVersion: 0 }))).toThrow(/schemaVersion/)
    expect(() => registry.register(group({ limits: { ...limits, timeoutMs: 0 } }))).toThrow(/timeoutMs/)
  })

  it('rejects a tool that another group already exposes', () => {
    const registry = createToolGroupRegistry()
    registry.register(group())
    expect(() => registry.register(group({
      id: 'capabilities',
      tools: [{ name: 'scry_session_list', description: 'x', inputSchema: { type: 'object' } }]
    }))).toThrow(/already exposed/)
  })

  it('lets a group handler answer with a tool result', async () => {
    const handle = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }))
    const registry = createToolGroupRegistry()
    registry.register(group({ handle }))

    const [served] = registry.for({ granted: ['session'], providerId: 'codex' })
    await served.handle({
      caller: { sessionKey: 's', providerSessionKey: 'p', providerId: 'codex', runId: 'r', hop: 0, grantId: 'g' },
      group: 'session',
      tool: 'scry_session_list',
      args: {},
      seq: 1
    })
    expect(handle).toHaveBeenCalledOnce()
  })
})
