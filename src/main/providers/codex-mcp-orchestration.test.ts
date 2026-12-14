import { describe, expect, it } from 'vitest'
import { codexMcpConfig } from './codex-mcp-config'

/**
 * Codex's injection tier is `in-memory`: the session endpoint travels in the thread config
 * (`thread/start`, `thread/resume`), which reaches the app-server over its own stdin/stdout.
 * argv and env are readable by any local user (`ps`, `ps -E`), so the session credential must
 * never be handed over through either one. This guards against reintroducing that route.
 */
describe('the session endpoint stays out of the Codex process argv and env', () => {
  it('adds no session server and no credential when only repository servers are configured', () => {
    const config = codexMcpConfig(undefined, undefined, 'NONCE1')
    expect(config.args.join(' ')).not.toContain('scry_mcp')
    expect(config.env).not.toHaveProperty('SCRY_MCP_TOKEN')
  })

  it('keeps the stdio launcher env file indirection instead of an inline map', () => {
    // A remote server's static header still travels by env-var name, never by value on argv.
    const config = codexMcpConfig({
      cwd: '/repo',
      fingerprint: 'sha256:fixture',
      env: {},
      targets: []
    }, undefined, 'NONCE2')
    expect(config.args.join(' ')).not.toContain('Authorization')
  })
})
