import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, stat, unlink, utimes } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  DingTalkApi,
  DingTalkAttachment,
  DingTalkAttachmentRequest,
  DingTalkConversationPage,
  DingTalkConversationSearchPage,
  DingTalkDownloadedAttachment,
  DingTalkError,
  DingTalkImagePreview,
  DingTalkImageRequest,
  DingTalkMessageHit,
  DingTalkMessagePage,
  DingTalkMessageSearchPage,
  DingTalkQuote,
  DingTalkQuoteImage,
  DingTalkQuoteRequest,
  DingTalkRecentConversationPage,
  DingTalkResult,
  DingTalkStatus,
  DingTalkUnreadConversation
} from '../../shared/dingtalk'
import { DINGTALK_LIMITS, formatDingTalkQuote } from '../../shared/dingtalk'
import { isSupportedImageMimeType } from '../../shared/runtime-input'
import { readDingTalkConfig, setDingTalkAgentRead, type DingTalkConfig } from './config'
import { resolveCodexBinary, resolveDwsBinary, runDws, runDwsViaCodex, type RunDwsOptions, type RunDwsResult, type RunDwsViaCodexOptions } from './dws'
import {
  normalizeAuthStatus,
  normalizeConversationList,
  normalizeMessageHits,
  normalizeMessageList,
  normalizeMessageSearchResult,
  normalizeProfileList,
  normalizeRecentConversations,
  normalizeUnreadConversations
} from './normalize'

type Runner = (options: RunDwsOptions) => Promise<RunDwsResult>

export interface DingTalkClientOptions {
  userData: string
  runner?: Runner
  codexRunner?: (options: RunDwsViaCodexOptions) => Promise<RunDwsResult>
  resolveBinary?: (configured?: string) => Promise<string | null>
  resolveCodex?: () => Promise<string | null>
  now?: () => Date
}

interface ResolvedContext {
  binary: string
  profile: string
  channel?: string
  userId: string
  userName: string
}

function statusToError(status: Exclude<DingTalkStatus, { state: 'ready' }>): DingTalkError {
  switch (status.state) {
    case 'dws_missing': return { code: 'dws_missing', message: status.message }
    case 'profile_missing': return { code: 'profile_missing', message: status.message }
    case 'unauthenticated': return { code: 'unauthenticated', message: status.message }
    default: return { code: 'command_failed', message: status.message }
  }
}

const DINGTALK_TIME_PATTERN = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/

function dingTalkTime(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function dingTalkIsoTime(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const hours = pad(Math.floor(Math.abs(offset) / 60))
  const minutes = pad(Math.abs(offset) % 60)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}${sign}${hours}:${minutes}`
}

const IMAGE_MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp'
}

function extensionOf(name: string): string {
  const match = /\.([A-Za-z0-9]{1,8})$/.exec(name)
  return match ? match[1]!.toLowerCase() : ''
}

function safeExtension(name: string, kind: 'image' | 'file'): string {
  const ext = extensionOf(name)
  if (kind === 'image') return IMAGE_MIME_BY_EXTENSION[ext] ? ext : 'bin'
  return /^[a-z0-9]{1,8}$/.test(ext) ? ext : 'bin'
}

function imageMime(name: string): string {
  return IMAGE_MIME_BY_EXTENSION[extensionOf(name)] ?? ''
}

const MEDIA_CACHE_MAX_BYTES = 200 * 1024 * 1024
const MEDIA_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000

export async function pruneMediaCache(directory: string, options: {
  maxBytes?: number
  ttlMs?: number
  now?: number
} = {}): Promise<void> {
  const maxBytes = options.maxBytes ?? MEDIA_CACHE_MAX_BYTES
  const ttlMs = options.ttlMs ?? MEDIA_CACHE_TTL_MS
  const now = options.now ?? Date.now()
  let entries
  try {
    entries = await readdir(directory, { withFileTypes: true })
  } catch {
    return
  }
  const kept: Array<{ path: string; size: number; mtimeMs: number }> = []
  let total = 0
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const file = join(directory, entry.name)
    try {
      const info = await stat(file)
      if (now - info.mtimeMs > ttlMs) {
        await unlink(file).catch(() => undefined)
        continue
      }
      // In-flight downloads write temp files before an atomic rename; never evict them by size.
      if (entry.name.endsWith('.tmp')) continue
      kept.push({ path: file, size: info.size, mtimeMs: info.mtimeMs })
      total += info.size
    } catch {
      // File vanished or is unreadable; leave cleanup to the next pass.
    }
  }
  if (total <= maxBytes) return
  kept.sort((a, b) => a.mtimeMs - b.mtimeMs)
  for (const item of kept) {
    if (total <= maxBytes) break
    await unlink(item.path).catch(() => undefined)
    total -= item.size
  }
}

function boundedString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > max) return undefined
  return trimmed
}

export class DingTalkClient implements DingTalkApi {
  private readonly userData: string
  private readonly runner: Runner
  private readonly codexRunner: (options: RunDwsViaCodexOptions) => Promise<RunDwsResult>
  private readonly resolveBinary: (configured?: string) => Promise<string | null>
  private readonly resolveCodex: () => Promise<string | null>
  private readonly now: () => Date
  private bridgeMode: 'auto' | 'codex' | 'direct' = 'auto'
  private codexBridgeActive = false
  private statusCache?: { expiresAt: number; value: DingTalkStatus; context?: ResolvedContext }
  private statusGeneration = 0
  private readonly mediaInflight = new Map<string, Promise<{ ok: true; path: string; size: number; fresh: boolean } | { ok: false; error: DingTalkError }>>()

  constructor(options: DingTalkClientOptions) {
    this.userData = options.userData
    this.runner = options.runner ?? runDws
    this.codexRunner = options.codexRunner ?? runDwsViaCodex
    this.resolveBinary = options.resolveBinary ?? resolveDwsBinary
    this.resolveCodex = options.resolveCodex ?? resolveCodexBinary
    this.now = options.now ?? (() => new Date())
  }

  private async runViaCodex(options: RunDwsOptions): Promise<RunDwsResult> {
    const codexBinary = await this.resolveCodex()
    if (!codexBinary) {
      return {
        ok: false,
        error: {
          code: 'enterprise_unauthorized',
          message: '钉钉只允许在受信任宿主（如 Codex）中调用 dws；请安装 Codex CLI 后重试'
        }
      }
    }
    return this.codexRunner({ ...options, codexBinary })
  }

  private async run(binary: string, args: string[], channel: string | undefined, timeoutMs = 30_000): Promise<RunDwsResult> {
    const options: RunDwsOptions = { binary, args, ...(channel ? { channel } : {}), timeoutMs }
    if (this.bridgeMode === 'codex' || (this.bridgeMode === 'auto' && this.codexBridgeActive)) {
      return this.runViaCodex(options)
    }
    const direct = await this.runner(options)
    if (direct.ok || direct.error.code !== 'enterprise_unauthorized' || this.bridgeMode === 'direct') return direct
    const bridged = await this.runViaCodex(options)
    if (bridged.ok) this.codexBridgeActive = true
    return bridged
  }

  private async resolveProfile(binary: string, channel: string | undefined, configured: string | undefined): Promise<{ ok: true; profile: string } | { ok: false; error: DingTalkError }> {
    if (configured) return { ok: true, profile: configured }
    const result = await this.run(binary, ['profile', 'list', '--format', 'json'], channel)
    if (!result.ok) {
      if (result.error.code === 'dws_missing') return { ok: false, error: result.error }
      return { ok: false, error: { code: 'profile_missing', message: `无法读取 dws profile: ${result.error.message}` } }
    }
    const profile = normalizeProfileList(result.value)
    if (!profile) {
      return { ok: false, error: { code: 'profile_missing', message: '没有可用的 dws profile；请先运行 dws auth login，或在用户数据目录的 dingtalk.json 配置 profile。' } }
    }
    return { ok: true, profile }
  }

  private async computeStatus(): Promise<{ status: DingTalkStatus; context?: ResolvedContext }> {
    let config: DingTalkConfig
    try {
      config = await readDingTalkConfig(this.userData)
    } catch (error) {
      return { status: { state: 'error', message: error instanceof Error ? error.message : '读取 dingtalk.json 失败' } }
    }
    const binary = await this.resolveBinary(config.binary)
    if (!binary) {
      return { status: { state: 'dws_missing', message: '未找到 dws 可执行文件；请先安装 DingTalk Workspace CLI。' } }
    }
    this.bridgeMode = config.bridge ?? 'auto'
    if (this.bridgeMode === 'direct') this.codexBridgeActive = false
    if (this.bridgeMode === 'codex') this.codexBridgeActive = true
    const profileResult = await this.resolveProfile(binary, config.channel, config.profile)
    if (!profileResult.ok) {
      const status: DingTalkStatus = profileResult.error.code === 'profile_missing'
        ? { state: 'profile_missing', message: profileResult.error.message }
        : profileResult.error.code === 'dws_missing'
          ? { state: 'dws_missing', message: profileResult.error.message }
          : { state: 'error', message: profileResult.error.message }
      return { status }
    }
    const profile = profileResult.profile
    const result = await this.run(binary, ['auth', 'status', '--format', 'json', '--profile', profile], config.channel)
    if (!result.ok) {
      if (result.error.code === 'unauthenticated') {
        return { status: { state: 'unauthenticated', profile, message: result.error.message } }
      }
      if (result.error.code === 'dws_missing') return { status: { state: 'dws_missing', message: result.error.message } }
      return { status: { state: 'error', message: result.error.message } }
    }
    let auth
    try {
      auth = normalizeAuthStatus(result.value)
    } catch (error) {
      return { status: { state: 'error', message: error instanceof Error ? error.message : '无法解析 auth status' } }
    }
    if (!auth.authenticated) {
      return { status: { state: 'unauthenticated', profile, message: auth.message ?? '钉钉未登录' } }
    }
    const context: ResolvedContext = {
      binary,
      profile,
      ...(config.channel ? { channel: config.channel } : {}),
      userId: auth.userId ?? '',
      userName: auth.userName ?? ''
    }
    return {
      status: { state: 'ready', profile, corpName: auth.corpName ?? '', userName: auth.userName ?? '', userId: auth.userId ?? '', agentRead: config.agentRead },
      context
    }
  }

  async setAgentRead(enabled: boolean): Promise<DingTalkResult<{ agentRead: boolean }>> {
    if (typeof enabled !== 'boolean') return { ok: false, error: { code: 'invalid_input', message: 'Agent 读取开关参数无效' } }
    try {
      await setDingTalkAgentRead(this.userData, enabled)
      this.statusGeneration += 1
      this.statusCache = undefined
      return { ok: true, value: { agentRead: enabled } }
    } catch (error) {
      return { ok: false, error: { code: 'command_failed', message: error instanceof Error ? error.message : '无法保存钉钉设置' } }
    }
  }

  async status(): Promise<DingTalkStatus> {
    const cached = this.statusCache
    if (cached && cached.expiresAt > Date.now()) return cached.value
    const generation = this.statusGeneration
    const computed = await this.computeStatus()
    if (generation === this.statusGeneration) {
      this.statusCache = {
        value: computed.status,
        expiresAt: Date.now() + (computed.status.state === 'ready' ? 30_000 : 0),
        ...(computed.context ? { context: computed.context } : {})
      }
    }
    return computed.status
  }

  private async readyContext(): Promise<{ ok: true; context: ResolvedContext } | { ok: false; error: DingTalkError }> {
    const status = await this.status()
    if (status.state !== 'ready') return { ok: false, error: statusToError(status) }
    const cached = this.statusCache?.context
    if (cached) return { ok: true, context: cached }
    const computed = await this.computeStatus()
    if (computed.status.state !== 'ready' || !computed.context) {
      return { ok: false, error: statusToError(computed.status.state === 'ready' ? { state: 'error', message: '钉钉上下文不可用' } : computed.status) }
    }
    return { ok: true, context: computed.context }
  }

  async conversations(input?: { cursor?: number; limit?: number }): Promise<DingTalkResult<DingTalkConversationPage>> {
    const ready = await this.readyContext()
    if (!ready.ok) return ready
    const { context } = ready
    const limitRaw = input?.limit
    const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw as number, 1), DINGTALK_LIMITS.conversations) : 50
    const cursor = Number.isInteger(input?.cursor) && (input!.cursor as number) >= 0 ? input!.cursor as number : undefined
    const args = [
      'chat', '+conversation-list', '--limit', String(limit),
      ...(cursor !== undefined ? ['--cursor', String(cursor)] : []),
      '--format', 'json', '--profile', context.profile
    ]
    const result = await this.run(context.binary, args, context.channel)
    if (!result.ok) return { ok: false, error: result.error }
    try {
      return { ok: true, value: normalizeConversationList(result.value, this.now()) }
    } catch (error) {
      return { ok: false, error: { code: 'invalid_output', message: error instanceof Error ? error.message : '无法解析会话列表' } }
    }
  }

  async messages(input: { conversationId: string; kind?: 'group' | 'direct'; limit?: number; before?: string }): Promise<DingTalkResult<DingTalkMessagePage>> {
    if (!input || typeof input !== 'object') return { ok: false, error: { code: 'invalid_input', message: '会话请求无效' } }
    const conversationId = boundedString(input.conversationId, 512)
    if (!conversationId) return { ok: false, error: { code: 'invalid_input', message: '会话 ID 无效' } }
    if (input.kind !== undefined && input.kind !== 'group' && input.kind !== 'direct') {
      return { ok: false, error: { code: 'invalid_input', message: '会话类型无效' } }
    }
    const before = input.before === undefined ? undefined : boundedString(input.before, 32)
    if (input.before !== undefined && (!before || !DINGTALK_TIME_PATTERN.test(before))) {
      return { ok: false, error: { code: 'invalid_input', message: '分页时间无效' } }
    }
    const ready = await this.readyContext()
    if (!ready.ok) return ready
    const { context } = ready
    const limitRaw = input.limit
    const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw as number, 1), DINGTALK_LIMITS.messages) : 30
    const args = [
      'chat', '+chat-messages', '--conversation-id', conversationId, '--limit', String(limit),
      ...(before ? ['--time', before, '--direction', 'older'] : []),
      '--format', 'json', '--profile', context.profile
    ]
    const result = await this.run(context.binary, args, context.channel, 45_000)
    if (!result.ok) return { ok: false, error: result.error }
    try {
      return {
        ok: true,
        value: normalizeMessageList(result.value, {
          conversationId,
          currentUserId: context.userId,
          currentUserName: context.userName
        })
      }
    } catch (error) {
      return { ok: false, error: { code: 'invalid_output', message: error instanceof Error ? error.message : '无法解析消息列表' } }
    }
  }

  async recentConversations(input?: { cursor?: string; limit?: number; start?: string; end?: string }): Promise<DingTalkResult<DingTalkRecentConversationPage>> {
    const ready = await this.readyContext()
    if (!ready.ok) return ready
    const { context } = ready
    const limit = Number.isInteger(input?.limit) ? Math.min(Math.max(input!.limit as number, 1), DINGTALK_LIMITS.recent) : 30
    const cursor = boundedString(input?.cursor, 2048)
    const startInput = input?.start === undefined ? undefined : boundedString(input.start, 32)
    const endInput = input?.end === undefined ? undefined : boundedString(input.end, 32)
    if ((input?.start !== undefined || input?.end !== undefined) &&
      (!startInput || !endInput || !DINGTALK_TIME_PATTERN.test(startInput) || !DINGTALK_TIME_PATTERN.test(endInput))) {
      return { ok: false, error: { code: 'invalid_input', message: '最近会话时间窗口无效' } }
    }
    const now = this.now()
    const end = endInput ?? dingTalkTime(now)
    const start = startInput ?? dingTalkTime(new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000))
    const args = [
      'chat', 'message', 'list-all',
      '--start', start, '--end', end,
      '--limit', String(limit),
      ...(cursor ? ['--cursor', cursor] : []),
      '--format', 'json', '--profile', context.profile
    ]
    const result = await this.run(context.binary, args, context.channel, 45_000)
    if (!result.ok) return { ok: false, error: result.error }
    try {
      return {
        ok: true,
        value: { ...normalizeRecentConversations(result.value, now), window: { start, end } }
      }
    } catch (error) {
      return { ok: false, error: { code: 'invalid_output', message: error instanceof Error ? error.message : '无法解析最近会话' } }
    }
  }

  async unreadConversations(input?: { count?: number }): Promise<DingTalkResult<{ items: DingTalkUnreadConversation[] }>> {
    const ready = await this.readyContext()
    if (!ready.ok) return ready
    const { context } = ready
    const count = Number.isInteger(input?.count) ? Math.min(Math.max(input!.count as number, 1), DINGTALK_LIMITS.unread) : DINGTALK_LIMITS.unread
    const args = ['chat', '+unread-chats', '--count', String(count), '--format', 'json', '--profile', context.profile]
    const result = await this.run(context.binary, args, context.channel, 45_000)
    if (!result.ok) return { ok: false, error: result.error }
    try {
      return { ok: true, value: { items: normalizeUnreadConversations(result.value) } }
    } catch (error) {
      return { ok: false, error: { code: 'invalid_output', message: error instanceof Error ? error.message : '无法解析未读会话' } }
    }
  }

  async mentions(input?: { days?: number; limit?: number }): Promise<DingTalkResult<{ items: DingTalkMessageHit[] }>> {
    const ready = await this.readyContext()
    if (!ready.ok) return ready
    const { context } = ready
    const days = Number.isInteger(input?.days) ? Math.min(Math.max(input!.days as number, 1), 30) : 7
    const limit = Number.isInteger(input?.limit) ? Math.min(Math.max(input!.limit as number, 1), DINGTALK_LIMITS.mentions) : DINGTALK_LIMITS.mentions
    const args = [
      'chat', '+at-me', '--days', String(days), '--limit', String(limit),
      '--format', 'json', '--profile', context.profile
    ]
    const result = await this.run(context.binary, args, context.channel, 45_000)
    if (!result.ok) return { ok: false, error: result.error }
    try {
      return { ok: true, value: { items: normalizeMessageHits(result.value) } }
    } catch (error) {
      return { ok: false, error: { code: 'invalid_output', message: error instanceof Error ? error.message : '无法解析 @我 消息' } }
    }
  }

  async searchConversations(input: { query: string; limit?: number }): Promise<DingTalkResult<DingTalkConversationSearchPage>> {
    if (!input || typeof input !== 'object') return { ok: false, error: { code: 'invalid_input', message: '搜索请求无效' } }
    if (typeof input.query !== 'string' || input.query.length > 200) {
      return { ok: false, error: { code: 'invalid_input', message: '搜索词无效' } }
    }
    const query = input.query.trim().toLowerCase()
    if (!query) return { ok: false, error: { code: 'invalid_input', message: '搜索词无效' } }
    const limit = Number.isInteger(input.limit) ? Math.min(Math.max(input.limit as number, 1), 100) : 50
    const matched = new Map<string, DingTalkUnreadConversation>()
    let cursor: number | undefined
    let complete = false
    let capped = false
    const maxPages = Math.ceil(DINGTALK_LIMITS.conversationScan / 100)
    for (let page = 0; page < maxPages; page += 1) {
      const result = await this.conversations({ limit: 100, ...(cursor !== undefined ? { cursor } : {}) })
      if (!result.ok) return result
      for (const item of result.value.items) {
        if (!item.name.toLowerCase().includes(query) || matched.has(item.id)) continue
        if (matched.size < limit) {
          matched.set(item.id, { id: item.id, name: item.name })
        } else {
          capped = true
          break
        }
      }
      if (capped) break
      if (result.value.nextCursor === null) {
        complete = true
        break
      }
      cursor = result.value.nextCursor
    }
    return { ok: true, value: { items: [...matched.values()], truncated: !complete || capped } }
  }

  async searchMessages(input: { query: string; days?: number; limit?: number }): Promise<DingTalkResult<DingTalkMessageSearchPage>> {
    if (!input || typeof input !== 'object') return { ok: false, error: { code: 'invalid_input', message: '搜索请求无效' } }
    const query = boundedString(input.query, 200)
    if (!query) return { ok: false, error: { code: 'invalid_input', message: '搜索词无效' } }
    const days = Number.isInteger(input.days) ? Math.min(Math.max(input.days as number, 1), 30) : 7
    const limit = Number.isInteger(input.limit) ? Math.min(Math.max(input.limit as number, 1), DINGTALK_LIMITS.searchMessages) : 20
    const ready = await this.readyContext()
    if (!ready.ok) return ready
    const { context } = ready
    const end = this.now()
    const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000)
    const args = [
      'chat', 'message', 'search', '--query', query,
      '--start', dingTalkIsoTime(start), '--end', dingTalkIsoTime(end),
      '--limit', String(limit),
      '--format', 'json', '--profile', context.profile
    ]
    const result = await this.run(context.binary, args, context.channel, 45_000)
    if (!result.ok) return { ok: false, error: result.error }
    try {
      return { ok: true, value: normalizeMessageSearchResult(result.value, limit) }
    } catch (error) {
      return { ok: false, error: { code: 'invalid_output', message: error instanceof Error ? error.message : '无法解析消息搜索' } }
    }
  }

  private mediaPath(conversationId: string, messageId: string, mediaId: string, name: string, kind: 'image' | 'file'): string {
    const hash = createHash('sha256').update(`${conversationId}\u0000${messageId}\u0000${mediaId}`).digest('hex').slice(0, 32)
    return join(this.userData, 'dingtalk-media', `${hash}.${safeExtension(name, kind)}`)
  }

  private downloadMedia(context: ResolvedContext, input: {
    conversationId: string
    messageId: string
    mediaId: string
    name: string
    kind: 'image' | 'file'
    maxBytes: number
  }): Promise<{ ok: true; path: string; size: number; fresh: boolean } | { ok: false; error: DingTalkError }> {
    const path = this.mediaPath(input.conversationId, input.messageId, input.mediaId, input.name, input.kind)
    const running = this.mediaInflight.get(path)
    if (running) return running
    const task = this.downloadMediaOnce(context, input, path).finally(() => {
      if (this.mediaInflight.get(path) === task) this.mediaInflight.delete(path)
    })
    this.mediaInflight.set(path, task)
    return task
  }

  private async downloadMediaOnce(context: ResolvedContext, input: {
    conversationId: string
    messageId: string
    mediaId: string
    name: string
    kind: 'image' | 'file'
    maxBytes: number
  }, path: string): Promise<{ ok: true; path: string; size: number; fresh: boolean } | { ok: false; error: DingTalkError }> {
    const directory = join(this.userData, 'dingtalk-media')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await pruneMediaCache(directory)
    try {
      const existing = await stat(path)
      if (existing.isFile() && existing.size > 0) {
        if (existing.size > input.maxBytes) return { ok: false, error: { code: 'too_large', message: `${input.name} 超过大小上限` } }
        const now = new Date()
        await utimes(path, now, now).catch(() => undefined)
        return { ok: true, path, size: existing.size, fresh: false }
      }
    } catch {
      // Not cached yet.
    }
    const temp = join(directory, `.tmp-${process.pid}-${randomUUID()}.tmp`)
    try {
      const result = await this.run(context.binary, [
        'chat', 'message', 'download-media',
        '--type', 'mediaId',
        '--resource-id', input.mediaId,
        '--message-id', input.messageId,
        '--open-conversation-id', input.conversationId,
        '--output', temp,
        '--format', 'json',
        '--profile', context.profile
      ], context.channel, 60_000)
      if (!result.ok) {
        return { ok: false, error: { code: 'download_failed', message: `${input.name}: ${result.error.message}` } }
      }
      let size: number
      try {
        const info = await stat(temp)
        if (!info.isFile() || info.size === 0) {
          return { ok: false, error: { code: 'download_failed', message: `${input.name}: 下载结果为空` } }
        }
        size = info.size
      } catch {
        return { ok: false, error: { code: 'download_failed', message: `${input.name}: 下载文件不存在` } }
      }
      if (size > input.maxBytes) {
        return { ok: false, error: { code: 'too_large', message: `${input.name} 超过大小上限` } }
      }
      try {
        await rename(temp, path)
      } catch (error) {
        return { ok: false, error: { code: 'download_failed', message: `${input.name}: ${error instanceof Error ? error.message : '保存下载文件失败'}` } }
      }
      return { ok: true, path, size, fresh: true }
    } finally {
      await unlink(temp).catch(() => undefined)
    }
  }

  async image(input: DingTalkImageRequest): Promise<DingTalkResult<DingTalkImagePreview>> {
    if (!input || typeof input !== 'object') return { ok: false, error: { code: 'invalid_input', message: '图片请求参数无效' } }
    const conversationId = boundedString(input.conversationId, 512)
    const messageId = boundedString(input.messageId, 512)
    const mediaId = boundedString(input.mediaId, 512)
    const name = boundedString(input.name, 255)
    if (!conversationId || !messageId || !mediaId || !name) {
      return { ok: false, error: { code: 'invalid_input', message: '图片请求参数无效' } }
    }
    const mime = imageMime(name)
    if (!mime) {
      return { ok: false, error: { code: 'invalid_input', message: '当前不支持预览该图片格式' } }
    }
    const ready = await this.readyContext()
    if (!ready.ok) return ready
    const downloaded = await this.downloadMedia(ready.context, {
      conversationId, messageId, mediaId, name, kind: 'image', maxBytes: DINGTALK_LIMITS.previewBytes
    })
    if (!downloaded.ok) return downloaded
    try {
      const bytes = await readFile(downloaded.path)
      return { ok: true, value: { dataUrl: `data:${mime};base64,${bytes.toString('base64')}` } }
    } catch (error) {
      return { ok: false, error: { code: 'download_failed', message: error instanceof Error ? error.message : '读取图片失败' } }
    }
  }

  async downloadAttachment(input: DingTalkAttachmentRequest): Promise<DingTalkResult<DingTalkDownloadedAttachment>> {
    if (!input || typeof input !== 'object') return { ok: false, error: { code: 'invalid_input', message: '附件请求参数无效' } }
    const conversationId = boundedString(input.conversationId, 512)
    const messageId = boundedString(input.messageId, 512)
    const mediaId = boundedString(input.mediaId, 512)
    const name = boundedString(input.name, 255)
    if (!conversationId || !messageId || !mediaId || !name || (input.kind !== 'image' && input.kind !== 'file')) {
      return { ok: false, error: { code: 'invalid_input', message: '附件请求参数无效' } }
    }
    const ready = await this.readyContext()
    if (!ready.ok) return ready
    const downloaded = await this.downloadMedia(ready.context, {
      conversationId, messageId, mediaId, name, kind: input.kind, maxBytes: DINGTALK_LIMITS.quoteBytes
    })
    if (!downloaded.ok) return downloaded
    return { ok: true, value: { path: downloaded.path, size: downloaded.size } }
  }

  async quote(input: DingTalkQuoteRequest): Promise<DingTalkResult<DingTalkQuote>> {
    if (!input || typeof input !== 'object') return { ok: false, error: { code: 'invalid_input', message: '引用请求无效' } }
    const conversationId = boundedString(input.conversationId, 512)
    const conversationName = boundedString(input.conversationName, 500)
    if (!conversationId || !conversationName || !Array.isArray(input.messages) || input.messages.length === 0 || input.messages.length > DINGTALK_LIMITS.quoteMessages) {
      return { ok: false, error: { code: 'invalid_input', message: '引用请求无效' } }
    }
    const messages = []
    for (const raw of input.messages) {
      const id = boundedString(raw?.id, 512)
      const senderName = boundedString(raw?.senderName, 200)
      const at = boundedString(raw?.at, 64)
      if (!id || !senderName || !at || typeof raw.text !== 'string' || raw.text.length > 100_000 || !Array.isArray(raw.attachments)) {
        return { ok: false, error: { code: 'invalid_input', message: '引用消息内容无效' } }
      }
      const attachments: DingTalkAttachment[] = []
      for (const rawAttachment of raw.attachments) {
        if (!rawAttachment || typeof rawAttachment !== 'object') {
          return { ok: false, error: { code: 'invalid_input', message: '引用附件内容无效' } }
        }
        const attachmentId = boundedString(rawAttachment.id, 256)
        const name = boundedString(rawAttachment.name, 255)
        const mediaId = rawAttachment.mediaId === undefined ? undefined : boundedString(rawAttachment.mediaId, 512)
        const size = rawAttachment.size === undefined ? undefined : Number.isFinite(rawAttachment.size) && rawAttachment.size >= 0 ? Math.round(rawAttachment.size) : undefined
        if (!attachmentId || !name || (rawAttachment.kind !== 'image' && rawAttachment.kind !== 'file') || (rawAttachment.mediaId !== undefined && !mediaId) || (rawAttachment.size !== undefined && size === undefined)) {
          return { ok: false, error: { code: 'invalid_input', message: '引用附件内容无效' } }
        }
        if (rawAttachment.kind === 'image') {
          const width = rawAttachment.width === undefined ? undefined : Number.isFinite(rawAttachment.width) && rawAttachment.width >= 0 ? Math.round(rawAttachment.width) : undefined
          const height = rawAttachment.height === undefined ? undefined : Number.isFinite(rawAttachment.height) && rawAttachment.height >= 0 ? Math.round(rawAttachment.height) : undefined
          if ((rawAttachment.width !== undefined && width === undefined) || (rawAttachment.height !== undefined && height === undefined)) {
            return { ok: false, error: { code: 'invalid_input', message: '引用附件内容无效' } }
          }
          const mimeType = boundedString(rawAttachment.mimeType, 128) ?? imageMime(name)
          attachments.push({ id: attachmentId, name, kind: 'image', mimeType, ...(mediaId ? { mediaId } : {}), ...(size !== undefined ? { size } : {}), ...(width !== undefined ? { width } : {}), ...(height !== undefined ? { height } : {}) })
        } else {
          const ext = boundedString(rawAttachment.ext, 16) ?? ''
          attachments.push({ id: attachmentId, name, kind: 'file', ext, ...(mediaId ? { mediaId } : {}), ...(size !== undefined ? { size } : {}) })
        }
      }
      messages.push({ id, senderName, at, text: raw.text, attachments })
    }
    const estimatedChars = messages.reduce((total, message) => total + message.text.length +
      message.senderName.length + message.at.length + 16 +
      message.attachments.reduce((sum, attachment) => sum + attachment.name.length + 32, 0), conversationName.length)
    if (estimatedChars > DINGTALK_LIMITS.quoteChars) {
      return { ok: false, error: { code: 'too_large', message: `引用内容超过 ${DINGTALK_LIMITS.quoteChars} 字符上限，请减少选择的消息。` } }
    }
    const ready = await this.readyContext()
    if (!ready.ok) return ready
    const { context } = ready
    const images: DingTalkQuoteImage[] = []
    const failures: DingTalkQuote['failures'] = []
    const downloadPathByAttachmentId = new Map<string, string>()
    const notDownloadedByAttachmentId = new Map<string, string>()
    let attachmentCount = 0
    let totalBytes = 0
    let imageBytes = 0
    for (const message of messages) {
      for (const attachment of message.attachments) {
        attachmentCount += 1
        const isImage = attachment.kind === 'image'
        const mimeType = isImage ? attachment.mimeType || imageMime(attachment.name) : undefined
        if (isImage && (!mimeType || !isSupportedImageMimeType(mimeType))) {
          const failure = '当前输入框不支持该图片格式'
          failures.push({ name: attachment.name, message: failure })
          notDownloadedByAttachmentId.set(attachment.id, failure)
          continue
        }
        const remaining = DINGTALK_LIMITS.quoteBytes - totalBytes
        const estimated = typeof attachment.size === 'number' && Number.isFinite(attachment.size) && attachment.size >= 0 ? attachment.size : 0
        const remainingImage = DINGTALK_LIMITS.quoteImageTotalBytes - imageBytes
        if (attachmentCount > DINGTALK_LIMITS.quoteAttachments || estimated > remaining || remaining <= 0 ||
          (isImage && (estimated > DINGTALK_LIMITS.quoteImageBytes || estimated > remainingImage))) {
          const message = isImage && (estimated > DINGTALK_LIMITS.quoteImageBytes || estimated > remainingImage)
            ? '图片超过单次引用大小上限，未下载'
            : '超过单次引用上限，未下载'
          failures.push({ name: attachment.name, message })
          notDownloadedByAttachmentId.set(attachment.id, message)
          continue
        }
        if (!attachment.mediaId) {
          failures.push({ name: attachment.name, message: '缺少可下载的媒体标识' })
          notDownloadedByAttachmentId.set(attachment.id, '缺少可下载的媒体标识')
          continue
        }
        const maxBytes = isImage
          ? Math.min(DINGTALK_LIMITS.quoteBytes, remaining, DINGTALK_LIMITS.quoteImageBytes, remainingImage)
          : Math.min(DINGTALK_LIMITS.quoteBytes, remaining)
        const downloaded = await this.downloadMedia(context, {
          conversationId,
          messageId: message.id,
          mediaId: attachment.mediaId,
          name: attachment.name,
          kind: attachment.kind,
          maxBytes
        })
        if (!downloaded.ok) {
          const message = isImage && downloaded.error.code === 'too_large'
            ? '图片超过单次引用大小上限，未下载'
            : downloaded.error.message
          failures.push({ name: attachment.name, message })
          notDownloadedByAttachmentId.set(attachment.id, message)
          continue
        }
        if (downloaded.size > remaining || (isImage && (downloaded.size > DINGTALK_LIMITS.quoteImageBytes || imageBytes + downloaded.size > DINGTALK_LIMITS.quoteImageTotalBytes))) {
          if (downloaded.fresh) await unlink(downloaded.path).catch(() => undefined)
          const message = isImage ? '图片超过单次引用大小上限，未下载' : '超过单次引用上限，未下载'
          failures.push({ name: attachment.name, message })
          notDownloadedByAttachmentId.set(attachment.id, message)
          continue
        }
        totalBytes += downloaded.size
        if (attachment.kind === 'file') {
          downloadPathByAttachmentId.set(attachment.id, downloaded.path)
          continue
        }
        imageBytes += downloaded.size
        try {
          const bytes = await readFile(downloaded.path)
          images.push({
            attachmentId: attachment.id,
            name: attachment.name,
            mimeType: mimeType || imageMime(downloaded.path),
            dataBase64: bytes.toString('base64'),
            size: downloaded.size,
            ...(attachment.width !== undefined ? { width: attachment.width } : {}),
            ...(attachment.height !== undefined ? { height: attachment.height } : {})
          })
        } catch (error) {
          const failure = error instanceof Error ? error.message : '读取图片失败'
          failures.push({ name: attachment.name, message: failure })
          notDownloadedByAttachmentId.set(attachment.id, failure)
        }
      }
    }
    const text = formatDingTalkQuote({ conversationName, messages, downloadPathByAttachmentId, notDownloadedByAttachmentId })
    if (text.length > DINGTALK_LIMITS.quoteChars) {
      return { ok: false, error: { code: 'too_large', message: `引用内容超过 ${DINGTALK_LIMITS.quoteChars} 字符上限，请减少选择的消息。` } }
    }
    return { ok: true, value: { text, images, failures } }
  }
}
