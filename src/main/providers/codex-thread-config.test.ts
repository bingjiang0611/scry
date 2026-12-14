import { describe, expect, it } from 'vitest'
import { codexAccess, codexThreadParams } from './codex-protocol'
import { assertCodexToolsServed } from './codex-served-tools'

const CONFIG = { mcp_servers: { scry_mcp: { url: 'http://127.0.0.1:1/mcp', http_headers: {} } } }

describe('a resumed Codex thread keeps the session tools', () => {
  it('carries the thread config on thread/resume, not only on thread/start', () => {
    const resumed = codexThreadParams({
      resume: 'thread-1',
      cwd: '/repo',
      access: codexAccess(undefined),
      threadConfig: CONFIG
    })
    expect(resumed.method).toBe('thread/resume')
    expect(resumed.params.config).toEqual(CONFIG)
  })

  it('still starts a thread with the same config', () => {
    const started = codexThreadParams({ cwd: '/repo', access: codexAccess(undefined), threadConfig: CONFIG })
    expect(started.method).toBe('thread/start')
    expect(started.params.config).toEqual(CONFIG)
  })
})

describe('the Codex session gate needs a tool, not just a server entry', () => {
  it('refuses a session server that lists no tools', () => {
    expect(() =>
      assertCodexToolsServed([{ name: 'scry_mcp', status: 'connected', toolNames: [] } as never], true)
    ).toThrow()
  })

  it('refuses when the session server only has a wrong status', () => {
    expect(() =>
      assertCodexToolsServed([{ name: 'scry_mcp', status: 'failed', toolNames: ['scry_thread_read'] } as never], true)
    ).toThrow()
  })

  it('accepts a session server that lists at least one tool', () => {
    expect(() =>
      assertCodexToolsServed([{ name: 'scry_mcp', status: 'connected', toolNames: ['scry_thread_read'] } as never], true)
    ).not.toThrow()
  })
})
