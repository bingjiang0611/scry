import { describe, expect, it } from 'vitest'
import { codexMcpConfig } from './codex'

// W32-B: empty and padded header values no longer stay on the argv. Only a header the
// config's own env_http_headers already names is left to that entry.
describe('Codex static header hand-off', () => {
  it('carries every static header for which the config has no env entry in the process env', () => {
    expect(codexMcpConfig({
      cwd: '/repo', fingerprint: 'sha256:test', env: {},
      targets: [{
        targetId: 'remote', name: 'remote', enabled: true,
        config: {
          type: 'http', url: 'https://mcp.example.test',
          headers: { 'X-Empty': '', 'X-Padded': ' v ', authorization: 'static', 'X-Key': 'k' },
          env_http_headers: { Authorization: 'USER_TOKEN' }
        }
      }]
    }, undefined, 'N')).toEqual({
      args: [
        '-c',
        'mcp_servers={"remote"={"url"="https://mcp.example.test","env_http_headers"={"Authorization"="USER_TOKEN","X-Empty"="SCRY_MCP_HEADER_N_0","X-Padded"="SCRY_MCP_HEADER_N_1","X-Key"="SCRY_MCP_HEADER_N_2"},"enabled"=true}}'
      ],
      env: { SCRY_MCP_HEADER_N_0: '', SCRY_MCP_HEADER_N_1: ' v ', SCRY_MCP_HEADER_N_2: 'k' }
    })
  })
})
