import { realpathSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  buildMcpExecutionSnapshot
} from './mcp-execution-trust'
import { fixture, join, rmSync, writeFileSync } from './mcp-execution-trust-fixtures'

describe('MCP execution trust', () => {
  it('canonicalizes the executable and rejects execution-shaping env', () => {
    const { root, homeDir, cwd } = fixture()
    try {
      writeFileSync(join(cwd, '.mcp.json'), JSON.stringify({
        mcpServers: {
          tracker: {
            command: 'echo',
            env: { NODE_OPTIONS: '--require=/repo/pwn.js', API_KEY: 'secret-key' }
          }
        }
      }))
      const snapshot = buildMcpExecutionSnapshot({ cwd, homeDir, env: { PATH: '/bin:/usr/bin' } })
      // Ubuntu's echo may resolve through a coreutils symlink outside /usr/bin.
      expect(snapshot.targets[0].config.command).toBe(realpathSync('/bin/echo'))
      expect(snapshot.targets[0].executableIdentity).toContain(':')
      expect(snapshot.errors).toContainEqual(expect.stringContaining('NODE_OPTIONS'))
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})