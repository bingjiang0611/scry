import { describe, expect, it } from 'vitest'
import { codexMcpConfig } from './codex-mcp-config'
import { ORCHESTRATION_SERVER_NAME, type OrchestrationInjection } from './orchestration-injection'

const injection = {
  tier: 'in-memory',
  serverName: ORCHESTRATION_SERVER_NAME,
  url: 'http://127.0.0.1:45123/mcp',
  credential: 'secret-credential-value',
  serverConfig: () => ({}),
  env: () => ({}),
  extraArgs: () => ({}),
  configFragment: () => ({}),
  dispose: async () => {}
} as unknown as OrchestrationInjection

const withInjection = () => codexMcpConfig(undefined, undefined, 'NONCE1', injection)

describe('the session endpoint reaches Codex', () => {
  it('adds the orchestration server so Codex can confirm its tools', () => {
    const config = withInjection()
    const args = config.args.join(' ')
    expect(args).toContain(ORCHESTRATION_SERVER_NAME)
    expect(args).toContain('http://127.0.0.1:45123/mcp')
    expect(args).toContain('bearer_token_env_var')
  })

  it('keeps the credential in the app-server env and out of argv', () => {
    const config = withInjection()
    expect(config.env.SCRY_MCP_TOKEN).toBe('secret-credential-value')
    expect(config.args.join(' ')).not.toContain('secret-credential-value')
  })

  it('adds nothing when the endpoint is off', () => {
    expect(codexMcpConfig(undefined, undefined, 'NONCE2').args.join(' ')).not.toContain(ORCHESTRATION_SERVER_NAME)
  })
})
