import { describe, expect, it } from 'vitest'
import { parseTomlDocument } from '../../shared/mcpguard/index'
import { codexMcpConfig } from './codex-mcp-config'
import type { AuthorizedMcpExecution } from './types'

// A user's own MCP server that we cannot hand over safely must leave the rest of the
// run alone: only that one server is skipped, and the reason travels with the config.
function execution(targets: unknown[]): AuthorizedMcpExecution {
  return {
    cwd: '/fixture',
    fingerprint: 'sha256:fixture',
    env: { PATH: '/approved/bin' },
    targets: targets as AuthorizedMcpExecution['targets']
  }
}

const remote = (name: string, config: Record<string, unknown>) => ({ enabled: true, name, config })

function servers(authorized: AuthorizedMcpExecution): Record<string, unknown> {
  const value = codexMcpConfig(authorized).args.find((arg) => arg.startsWith('mcp_servers='))
  expect(value).toBeDefined()
  return parseTomlDocument(value!).mcp_servers as Record<string, unknown>
}

describe('a server Codex cannot be handed safely', () => {
  it('skips only the server whose header is not a string', () => {
    const config = codexMcpConfig(execution([
      remote('good', { url: 'https://good.example/mcp' }),
      remote('bad', { url: 'https://bad.example/mcp', headers: { 'X-Api-Key': 42 } })
    ]))
    expect(config.skipped?.map((item) => item.name)).toEqual(['bad'])
    expect(config.skipped?.[0].reason).toContain('X-Api-Key')
    const generated = servers(execution([
      remote('good', { url: 'https://good.example/mcp' }),
      remote('bad', { url: 'https://bad.example/mcp', headers: { 'X-Api-Key': 42 } })
    ]))
    expect(Object.keys(generated)).toEqual(['good'])
  })

  it('skips only the stdio server whose env cannot reach the child', () => {
    const config = codexMcpConfig(execution([
      remote('good', { url: 'https://good.example/mcp' }),
      remote('local', { command: '/usr/bin/whatever', args: [], env: { 'A B': 'x' } })
    ]))
    expect(config.skipped?.map((item) => item.name)).toEqual(['local'])
    expect(config.skipped?.[0].reason).toContain('env')
  })

  it('reports nothing when every server can be handed over', () => {
    const config = codexMcpConfig(execution([remote('good', { url: 'https://good.example/mcp' })]))
    expect(config.skipped).toBeUndefined()
    expect(Object.keys(servers(execution([remote('good', { url: 'https://good.example/mcp' })])))).toEqual(['good'])
  })
})
