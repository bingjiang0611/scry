import { beforeEach, describe, expect, it, vi } from 'vitest'
const qoderAccess = vi.hoisted(() => ({
  current: { status: 'missing', canOpenSystemSettings: false, credentialPath: '/home/test/.qoder/.auth/user' } as {
    status: string; canOpenSystemSettings: boolean; credentialPath: string
  }
}))
vi.mock('./providers/qoder-auth-access', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./providers/qoder-auth-access')>()
  return { ...actual, probeQoderAuthAccess: () => qoderAccess.current }
})
import { classifyError } from './error-classify'

describe('classifyError', () => {
  it('未登录 → auth', () => {
    expect(classifyError('Not logged in · Please run /login').category).toBe('auth')
    expect(classifyError('Not logged in · Please run /login').hint).toContain('登录')
  })
  it('找不到可执行 → cli', () => {
    expect(classifyError('spawn node ENOENT').category).toBe('cli')
  })
  it('限流 → rate', () => {
    expect(classifyError('HTTP 429 rate limit exceeded').category).toBe('rate')
  })
  it('网络 → network', () => {
    expect(classifyError('fetch failed: ECONNREFUSED').category).toBe('network')
  })
  it('输入上下文超长 → input_context_overflow', () => {
    expect(classifyError('context_length_exceeded: prompt is too long').category).toBe('input_context_overflow')
    expect(classifyError('context_length_exceeded: prompt is too long').hint).toContain('compact')
  })
  it('输出达到上限 → output_token_limit', () => {
    const result = classifyError('finish_reason: length')
    expect(result.category).toBe('output_token_limit')
    expect(result.hint).toContain('继续生成')
  })
  it('模糊 token limit 不再误导用户精简上下文', () => {
    expect(classifyError('token limit reached')).toEqual({ category: 'unknown', hint: '' })
  })
  it('mcp → mcp', () => {
    expect(classifyError('MCP server connection timed out').category).toBe('mcp')
  })
  it('其他 → unknown，无 hint', () => {
    const r = classifyError('something weird happened')
    expect(r.category).toBe('unknown')
    expect(r.hint).toBe('')
  })

  describe('Qoder 鉴权错误区分系统拦截与未登录', () => {
    beforeEach(() => {
      qoderAccess.current = { status: 'missing', canOpenSystemSettings: false, credentialPath: '/home/test/.qoder/.auth/user' }
    })
    const message = 'Authentication required. Log in with qodercli login or provide valid SDK credentials.'

    it('未登录提示使用 qodercli login', () => {
      expect(classifyError(message, 'qoder')).toEqual({
        category: 'auth',
        hint: 'Qoder 未登录：在终端运行 `qodercli login` 后重试'
      })
    })

    it('macOS 拦截登录数据时提示文件与文件夹授权', () => {
      qoderAccess.current = { status: 'denied', canOpenSystemSettings: true, credentialPath: '/home/test/.qoder/.auth/user' }
      const result = classifyError(message, 'qoder')
      expect(result.category).toBe('auth')
      expect(result.hint).toContain('文件与文件夹')
      expect(result.hint).not.toContain('qodercli login')
    })

    it('Linux 权限拒绝不建议打开 macOS 系统设置', () => {
      qoderAccess.current = { status: 'denied', canOpenSystemSettings: false, credentialPath: '/home/test/.qoder/.auth/user' }
      const result = classifyError(message, 'qoder')
      expect(result.category).toBe('auth')
      expect(result.hint).toContain('.qoder/.auth')
      expect(result.hint).not.toContain('系统设置')
    })

    it('Qoder 的 MCP 认证错误仍归为 mcp', () => {
      qoderAccess.current = { status: 'denied', canOpenSystemSettings: true, credentialPath: '/home/test/.qoder/.auth/user' }
      expect(classifyError('MCP server x: authentication required', 'qoder')).toEqual({
        category: 'mcp',
        hint: 'MCP 连接问题：到 MCP 面板「测试连接」排查'
      })
    })
  })

  // A native session id contains hex segments, so a 429 inside one is not an HTTP status.
  describe('会话 ID / 长数字里的 429 不被判为限流', () => {
    const resumeText = (id: string) => `provider_resume_unavailable: 原生会话不存在：${id}`

    it.each([
      'smoke-session-0a891b63-f117-4297-b01b-f1104e17881f',
      'smoke-session-0a891b63-f117-429a-b01b-f1104e17881f',
      'smoke-session-0a891b63-f117-429-b01b-f1104e17881f'
    ])('会话 ID %s → resume', (id) => {
      expect(classifyError(resumeText(id)).category).toBe('resume')
    })

    it('普通长数字里的 429 → resume', () => {
      expect(classifyError('provider_resume_unavailable: run 1429 gone').category).toBe('resume')
      expect(classifyError('provider_resume_unavailable: run 4290001 gone').category).toBe('resume')
    })

    it('真正的 429 仍判为限流', () => {
      expect(classifyError('429 Too Many Requests').category).toBe('rate')
      expect(classifyError('status code 429').category).toBe('rate')
      expect(classifyError('429').category).toBe('rate')
    })

    it('认证优先级不变', () => {
      expect(classifyError('Not logged in: session smoke-session-0a891b63-f117-429a-b01b-f1104e17881f').category).toBe('auth')
    })
  })

  it('antigravity 未登录 / 缺 CLI / 配额受限给出专属提示，不串台到 claude', () => {
    const auth = classifyError('unauthorized (-32000): authentication required', 'antigravity')
    expect(auth.category).toBe('auth')
    expect(auth.hint).toContain('agy')
    expect(auth.hint).not.toContain('claude')

    const cli = classifyError('spawn agy ENOENT', 'antigravity')
    expect(cli.category).toBe('cli')
    expect(cli.hint).toContain('SCRY_AGY_PATH')
    expect(cli.hint).not.toContain('claude')

    const quota = classifyError('RESOURCE_EXHAUSTED: quota exceeded', 'antigravity')
    expect(quota.category).toBe('rate')
    expect(quota.hint).toContain('Antigravity')

    // S1: authentication required 限定到 antigravity，不影响其他 Provider 的 MCP 归类
    expect(classifyError('MCP server x: authentication required').category).toBe('mcp')
    expect(classifyError('MCP server x: authentication required', 'claude').category).toBe('mcp')
    const agyAcpHint = classifyError('Antigravity 未登录：在终端运行 agy 完成登录（或 agy acp --login），再回到 Scry 刷新', 'antigravity')
    expect(agyAcpHint.category).toBe('auth')
    expect(agyAcpHint.hint).toContain('agy')
  })
})

// C4: a quota failure must carry its reset time to the App, otherwise the only recovery is
// 「稍后重试」 and the user cannot tell when.
describe('classifyError carries the usage limit', () => {
  it('reads the reset time out of a rate-limit message', () => {
    const classified = classifyError('429 rate limit reached, resets in 2 hours', 'claude')
    expect(classified.category).toBe('rate')
    expect(classified.usageLimit).toMatchObject({ provider: 'claude', source: 'relative' })
    expect(typeof classified.usageLimit?.resetAt).toBe('number')
  })

  it('omits the limit for failures that are not about quota', () => {
    expect(classifyError('MCP connection failed', 'claude').usageLimit).toBeUndefined()
  })
})
