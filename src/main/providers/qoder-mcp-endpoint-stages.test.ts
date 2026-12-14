import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { startMcpBaseServer, type McpBaseServer } from '../../daemon/mcp/base-server'
import { createSessionCredentialRegistry } from '../../daemon/mcp/session-credential-registry'
import { createToolGroupRegistry, type ToolGroup } from '../../daemon/mcp/tool-group'
import { configureRunStageTiming } from '../run-stage-timing'

const runId = 'run-endpoint-stages'
let credential = ''

const group: ToolGroup = {
  id: 'history.read',
  schemaVersion: 1,
  access: 'read',
  tools: [{
    name: 'scry_thread_read',
    description: 'Read frozen history',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    annotations: { readOnlyHint: true }
  }],
  limits: { perRun: 20, perMinute: 6, maxConcurrent: 2, timeoutMs: 200 },
  providers: {},
  handle: async () => ({ content: [{ type: 'text', text: 'ok' }] })
}

const directories: string[] = []
const temp = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'scry-mcp-stages-'))
  directories.push(directory)
  return directory
}

interface Mark { runId: string; stage: string; at: number }

const readMarks = (directory: string): Mark[] =>
  readFileSync(join(directory, 'diagnostics', 'run-timing.ndjson'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line) as Mark)

/**
 * W33-D: the daemon endpoint's own receipts. They are what tells a slow CLI connect from a slow
 * tool-list transfer or a slow model prefill: both marks are written in the daemon process, the
 * same clock `providerStart` and `firstOutput` use.
 */
describe('MCP endpoint stage marks', () => {
  let server: McpBaseServer

  beforeEach(async () => {
    const registry = createSessionCredentialRegistry()
    credential = registry.issue({
      sessionKey: 'session-stages', providerSessionKey: 'provider-stages', providerId: 'qoder', groups: ['history.read']
    }).credential
    const groups = createToolGroupRegistry()
    groups.register(group)
    server = await startMcpBaseServer({
      credentials: registry,
      groups,
      resolveCaller: () => ({
        ok: true,
        caller: {
          sessionKey: 'session-stages', providerSessionKey: 'provider-stages',
          providerId: 'qoder', runId, hop: 0, grantId: 'grant-stages'
        },
        groups: ['history.read']
      })
    })
  })

  afterEach(async () => {
    delete process.env.SCRY_RUN_TIMING
    configureRunStageTiming(null)
    await server.close()
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
  })

  const post = (body: unknown): Promise<Response> => fetch(server.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${credential}` },
    body: JSON.stringify(body)
  })

  it('stamps initialize before tools/list, on the calling run', async () => {
    process.env.SCRY_RUN_TIMING = '1'
    const directory = temp()
    configureRunStageTiming(directory)
    expect((await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).status).toBe(200)
    expect((await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).status).toBe(200)

    const marks = readMarks(directory)
    expect(marks.map((mark) => `${mark.runId}:${mark.stage}`))
      .toEqual([`${runId}:mcpInitialize`, `${runId}:mcpToolsList`])
    expect(marks[1]!.at).toBeGreaterThanOrEqual(marks[0]!.at)
  })

  it('stamps nothing when the measurement variable is unset', async () => {
    const directory = temp()
    configureRunStageTiming(directory)
    await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    expect(() => readMarks(directory)).toThrow()
  })
})