// A1：把 SDK / claude 的错误信息归类，给用户可见的恢复提示（借鉴 CodePilot error-classifier 的分类思路，按观测关键路径裁剪）。

import type { ProviderId } from '../shared/provider'
import { classifyRunTermination, runTerminationHint } from '../shared/runtime'
import { parseUsageLimit, type UsageLimit } from './providers/usage-limit'
import { hasProviderResumeFailureCode } from './providers/provider-resume-failure'
import { probeQoderAuthAccess, qoderAuthAccessHint } from './providers/qoder-auth-access'

const QODER_AUTH_ERROR = /authentication required|qodercli login|auth_required|qoder 登录数据/i

// `429` is an HTTP status, but it also occurs inside native session ids (`...-429a-...`) and longer
// numbers, so only a standalone token is throttling; otherwise a resume failure is never retried.
const RATE_LIMIT_429 = /(?:^|[^\w-])429(?:[^\w-]|$)/

export interface ClassifiedError {
  category: string
  hint: string
  /** C4: a quota failure carries its reset time, so the App can offer a timed recovery. */
  usageLimit?: UsageLimit
}

export function classifyError(message: string, providerId?: ProviderId, cwd?: string): ClassifiedError {
  const m = (message || '').toLowerCase()
  if (providerId === 'qoder' && !m.includes('mcp') && (QODER_AUTH_ERROR.test(message) || QODER_AUTH_ERROR.test(m))) {
    const access = probeQoderAuthAccess({ cwd })
    if (access.status === 'denied') {
      return { category: 'auth', hint: qoderAuthAccessHint(access) }
    }
    return { category: 'auth', hint: 'Qoder 未登录：在终端运行 `qodercli login` 后重试' }
  }
  if (
    m.includes('not logged in') ||
    m.includes('please run /login') ||
    m.includes('unauthorized') ||
    (providerId === 'antigravity' && (
      m.includes('authentication required') ||
      m.includes('-32000') ||
      m.includes('agy --login') ||
      m.includes('agy acp --login') ||
      m.includes('antigravity 未登录') ||
      m.includes('no browser')
    ))
  ) {
    if (providerId === 'antigravity') {
      return { category: 'auth', hint: '未登录：在终端运行 `agy` 登录（或 `agy --login`），完成后重试' }
    }
    return { category: 'auth', hint: '未登录：在终端跑 `claude`（或 `claude setup-token`）登录后重试' }
  }
  if (m.includes('enoent') || m.includes('command not found') || m.includes('spawn')) {
    if (providerId === 'antigravity') {
      return { category: 'cli', hint: '找不到 `agy` 可执行文件：检查 PATH，或通过 `SCRY_AGY_PATH` 指定绝对路径' }
    }
    return { category: 'cli', hint: '找不到 claude / node 可执行：检查 PATH，或用 nvm v22 启动' }
  }
  if (
    RATE_LIMIT_429.test(m) ||
    m.includes('rate limit') ||
    m.includes('overloaded') ||
    (providerId === 'antigravity' && (m.includes('quota') || m.includes('resource_exhausted')))
  ) {
    // A parsed reset time turns「稍后重试」into a time the App can count down.
    const usageLimit = providerId ? parseUsageLimit(message, { provider: providerId, now: Date.now() }) : undefined
    const limit = usageLimit ? { usageLimit } : {}
    if (providerId === 'antigravity') {
      return { category: 'rate', hint: 'Antigravity 配额或请求频率受限：稍后重试或切换模型', ...limit }
    }
    return { category: 'rate', hint: 'API 限流 / 过载：稍后重试', ...limit }
  }
  // C4: the Provider's fixed code decides this, so the same failure cannot change category when the
  // CLI rewords its message.
  if (hasProviderResumeFailureCode(message)) {
    return { category: 'resume', hint: '原生会话已不存在：将自动新开会话并交接历史' }
  }
  // C4: the stored native session is gone, so continuing it is impossible — not a network problem.
  // A fresh session is the recovery, which is why this needs its own category.
  if (
    m.includes('no rollout found') ||
    m.includes('session not found') ||
    m.includes('session does not exist') ||
    m.includes('unknown session') ||
    m.includes('thread not found') ||
    m.includes('cannot resume') ||
    m.includes('resume failed') ||
    m.includes('原生会话不存在') ||
    m.includes('无法续接')
  ) {
    return { category: 'resume', hint: '原生会话已不存在：将自动新开会话并交接历史' }
  }
  if (m.includes('econnrefused') || m.includes('etimedout') || m.includes('network') || m.includes('fetch failed')) {
    return { category: 'network', hint: '网络问题：检查连接 / 代理' }
  }
  const termination = classifyRunTermination({ message })
  if (termination) {
    return { category: termination, hint: runTerminationHint(termination) }
  }
  if (m.includes('mcp')) {
    return { category: 'mcp', hint: 'MCP 连接问题：到 MCP 面板「测试连接」排查' }
  }
  return { category: 'unknown', hint: '' }
}
