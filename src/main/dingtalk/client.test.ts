import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DINGTALK_LIMITS, type DingTalkQuoteRequest } from '../../shared/dingtalk'
import { DingTalkClient, pruneMediaCache } from './client'
import type { RunDwsOptions, RunDwsResult, RunDwsViaCodexOptions } from './dws'
import { classifyDwsError } from './dws'

const tempDirs: string[] = []

async function userDataWithConfig(config: Record<string, unknown>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'scry-dingtalk-test-'))
  tempDirs.push(dir)
  await writeFile(join(dir, 'dingtalk.json'), JSON.stringify(config))
  return dir
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

type Script = (options: RunDwsOptions) => RunDwsResult | Promise<RunDwsResult>

function scriptedRunner(script: Script, calls: RunDwsOptions[]): (options: RunDwsOptions) => Promise<RunDwsResult> {
  return async (options) => {
    calls.push(options)
    return script(options)
  }
}

const readyAuth: RunDwsResult = {
  ok: true,
  value: { authenticated: true, corp_name: '阿里巴巴', user_name: '鲍炳江', user_id: '383448' },
  stdout: ''
}

const fakeBinary = async (): Promise<string> => '/fake/dws'

describe('DingTalkClient', () => {
  it('reports missing binary and profile before running dws', async () => {
    const dir = await userDataWithConfig({})
    const missing = new DingTalkClient({ userData: dir, resolveBinary: async () => null })
    expect(await missing.status()).toMatchObject({ state: 'dws_missing' })

    const noProfile = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      runner: async () => ({ ok: true, value: { profiles: [] }, stdout: '' })
    })
    expect(await noProfile.status()).toMatchObject({ state: 'profile_missing' })
  })

  it('reports ready status, profile fallback and unauthenticated errors', async () => {
    const dir = await userDataWithConfig({ channel: 'chan-1' })
    const calls: RunDwsOptions[] = []
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      runner: scriptedRunner((options) => {
        if (options.args[0] === 'profile') return { ok: true, value: { currentProfile: 'corp:1' }, stdout: '' }
        if (options.args[0] === 'auth') return readyAuth
        return { ok: false, error: { code: 'command_failed', message: 'unexpected' } }
      }, calls)
    })
    await expect(client.status()).resolves.toEqual({
      state: 'ready', profile: 'corp:1', corpName: '阿里巴巴', userName: '鲍炳江', userId: '383448', agentRead: true
    })
    const authCall = calls.find((call) => call.args[0] === 'auth')
    expect(authCall?.channel).toBe('chan-1')
    expect(authCall?.args).toContain('corp:1')

    const unauthDir = await userDataWithConfig({ profile: 'corp:1' })
    const unauth = new DingTalkClient({
      userData: unauthDir,
      resolveBinary: fakeBinary,
      runner: async () => ({ ok: false, error: { code: 'unauthenticated', message: 'ENTERPRISE_NOT_AUTHORIZED' } })
    })
    await expect(unauth.status()).resolves.toMatchObject({ state: 'unauthenticated', profile: 'corp:1' })
  })

  it('classifies ENTERPRISE_NOT_AUTHORIZED as enterprise_unauthorized', () => {
    expect(classifyDwsError({
      error: { server_error_code: 'ENTERPRISE_NOT_AUTHORIZED', message: 'DWS 应用凭证验证未通过' }
    })).toEqual({ code: 'enterprise_unauthorized', message: 'ENTERPRISE_NOT_AUTHORIZED: DWS 应用凭证验证未通过' })
    expect(classifyDwsError({ message: 'max_tokens exceeded' }).code).toBe('command_failed')
    expect(classifyDwsError({ message: 'invalid_token' }).code).toBe('unauthenticated')
  })

  it('bridges through Codex after an enterprise rejection and reuses the bridge', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1', bridge: 'auto' })
    const directCalls: RunDwsOptions[] = []
    const codexCalls: RunDwsViaCodexOptions[] = []
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      resolveCodex: async () => '/fake/codex',
      runner: scriptedRunner((options) => {
        if (options.args[0] === 'auth') return readyAuth
        if (options.args[1] === '+conversation-list') {
          return { ok: false, error: { code: 'enterprise_unauthorized', message: 'ENTERPRISE_NOT_AUTHORIZED: DWS 应用凭证验证未通过' } }
        }
        return { ok: false, error: { code: 'command_failed', message: 'unexpected' } }
      }, directCalls),
      codexRunner: async (options) => {
        codexCalls.push(options)
        return { ok: true, value: { conversations: [{ openConversationId: 'cid-1', title: '发布群' }] }, stdout: '' }
      }
    })
    await expect(client.conversations()).resolves.toMatchObject({ ok: true, value: { items: [{ id: 'cid-1' }] } })
    await expect(client.conversations()).resolves.toMatchObject({ ok: true })
    expect(directCalls.filter((call) => call.args[1] === '+conversation-list')).toHaveLength(1)
    expect(codexCalls).toHaveLength(2)
    expect(codexCalls[0]).toMatchObject({ binary: '/fake/dws', codexBinary: '/fake/codex' })
    expect(codexCalls[0]?.args.slice(0, 2)).toEqual(['chat', '+conversation-list'])
  })

  it('reports enterprise_unauthorized when Codex bridge is unavailable or disabled', async () => {
    const rejected: RunDwsResult = {
      ok: false,
      error: { code: 'enterprise_unauthorized', message: 'ENTERPRISE_NOT_AUTHORIZED: DWS 应用凭证验证未通过' }
    }
    const autoDir = await userDataWithConfig({ profile: 'corp:1' })
    const auto = new DingTalkClient({
      userData: autoDir,
      resolveBinary: fakeBinary,
      resolveCodex: async () => null,
      runner: async (options) => options.args[0] === 'auth' ? readyAuth : rejected
    })
    await expect(auto.conversations()).resolves.toMatchObject({
      ok: false,
      error: { code: 'enterprise_unauthorized', message: expect.stringContaining('Codex') }
    })

    const directDir = await userDataWithConfig({ profile: 'corp:1', bridge: 'direct' })
    let resolveCodexCalled = false
    const direct = new DingTalkClient({
      userData: directDir,
      resolveBinary: fakeBinary,
      resolveCodex: async () => {
        resolveCodexCalled = true
        return '/fake/codex'
      },
      runner: async (options) => options.args[0] === 'auth' ? readyAuth : rejected
    })
    await expect(direct.conversations()).resolves.toMatchObject({ ok: false, error: { code: 'enterprise_unauthorized' } })
    expect(resolveCodexCalled).toBe(false)
  })

  it('lists conversations with bounded limits and maps malformed output', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1' })
    const calls: RunDwsOptions[] = []
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      now: () => new Date(2026, 11, 22, 12, 0, 0),
      runner: scriptedRunner((options) => {
        if (options.args[0] === 'auth') return readyAuth
        return {
          ok: true,
          value: {
            conversations: [
              { openConversationId: 'cid-1', title: '发布群', conversationType: 2, unreadCount: 2 },
              { openConversationId: 'cid-2', name: '张三', conversationType: 1 }
            ],
            nextCursor: '9'
          },
          stdout: ''
        }
      }, calls)
    })
    const result = await client.conversations({ cursor: 3, limit: 500 })
    expect(result).toEqual({
      ok: true,
      value: {
        items: [
          { id: 'cid-1', name: '发布群', kind: 'group', preview: '', time: '', unread: true, mention: false },
          { id: 'cid-2', name: '张三', kind: 'direct', preview: '', time: '', unread: false, mention: false }
        ],
        nextCursor: 9
      }
    })
    const call = calls.find((item) => item.args[1] === '+conversation-list')
    expect(call?.args).toEqual([
      'chat', '+conversation-list', '--limit', '100', '--cursor', '3', '--format', 'json', '--profile', 'corp:1'
    ])

    const malformed = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      runner: async (options) => options.args[0] === 'auth' ? readyAuth : { ok: true, value: {}, stdout: '' }
    })
    await expect(malformed.conversations()).resolves.toMatchObject({ ok: false, error: { code: 'invalid_output' } })
  })

  it('reads projected messages with +chat-messages and pages older with nextTime', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1' })
    const calls: RunDwsOptions[] = []
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      now: () => new Date(2026, 11, 22, 12, 0, 0),
      runner: scriptedRunner((options) => {
        if (options.args[0] === 'auth') return readyAuth
        return {
          ok: true,
          value: {
            messages: [{
              messageId: 'm1', sender: '鲍炳江', createTime: '2026-12-22 10:30:00', text: 'hi',
              quotedMessage: { sender: '李四', content: '原文', createTime: '2026-12-22 10:00:00' },
              reactions: { counts: [{ emoji: 'OK', count: 2 }] }
            }],
            hasMore: true,
            nextPage: { time: '2026-12-22 10:30:00' }
          },
          stdout: ''
        }
      }, calls)
    })
    const page = await client.messages({ conversationId: 'cid-1', kind: 'group', limit: 20 })
    expect(page.ok && page.value).toMatchObject({
      hasMore: true,
      nextTime: '2026-12-22 10:30:00',
      items: [{
        id: 'm1', senderName: '鲍炳江', mine: true, text: 'hi',
        quoted: { senderName: '李四', at: '2026-12-22 10:00', text: '原文' },
        reactions: [{ emoji: 'OK', count: 2 }]
      }]
    })
    expect(calls.find((item) => item.args.includes('+chat-messages'))?.args).toEqual([
      'chat', '+chat-messages', '--conversation-id', 'cid-1', '--limit', '20', '--format', 'json', '--profile', 'corp:1'
    ])

    const older = await client.messages({ conversationId: 'cid-2', before: '2026-12-22 10:30:00', limit: 2 })
    expect(older.ok).toBe(true)
    expect(calls.filter((item) => item.args.includes('+chat-messages')).at(-1)?.args).toEqual([
      'chat', '+chat-messages', '--conversation-id', 'cid-2', '--limit', '2',
      '--time', '2026-12-22 10:30:00', '--direction', 'older',
      '--format', 'json', '--profile', 'corp:1'
    ])
    await expect(client.messages({ conversationId: 'cid-1', before: 'not a time' })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    await expect(client.messages({ conversationId: 'cid-1', kind: 'nope' as never })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
  })

  it('loads recent activity, unread chats and mentions from dws', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1' })
    const calls: RunDwsOptions[] = []
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      now: () => new Date(2026, 11, 23, 20, 0, 0),
      runner: scriptedRunner((options) => {
        if (options.args[0] === 'auth') return readyAuth
        if (options.args.includes('list-all')) {
          return {
            ok: true,
            value: {
              result: {
                conversationMessagesList: [{
                  title: '发布群', singleChat: false, openConversationId: 'cid-1',
                  messages: [{ sender: '张三', content: '今晚发版', createTime: '2026-12-23 10:32:00' }]
                }],
                hasMore: false
              }
            },
            stdout: ''
          }
        }
        if (options.args.includes('+unread-chats')) {
          return { ok: true, value: { conversations: [{ conversationId: 'cid-1', name: '发布群' }] }, stdout: '' }
        }
        if (options.args.includes('+at-me')) {
          return {
            ok: true,
            value: { messages: [{ conversation: '发布群', conversationId: 'cid-1', messageId: 'm1', sender: '张三', text: '@鲍炳江 看下', time: '2026-12-23 12:11:59' }] },
            stdout: ''
          }
        }
        return { ok: false, error: { code: 'command_failed', message: 'unexpected' } }
      }, calls)
    })
    const recent = await client.recentConversations({ limit: 500 })
    expect(recent).toMatchObject({
      ok: true,
      value: {
        nextCursor: null,
        window: { start: '2026-12-20 20:00:00', end: '2026-12-23 20:00:00' },
        items: [{ id: 'cid-1', name: '发布群', kind: 'group', preview: '今晚发版', lastSender: '张三', time: '10:32', unread: false }]
      }
    })
    const listCall = calls.find((item) => item.args.includes('list-all'))
    expect(listCall?.args).toEqual([
      'chat', 'message', 'list-all', '--start', '2026-12-20 20:00:00', '--end', '2026-12-23 20:00:00',
      '--limit', '50', '--format', 'json', '--profile', 'corp:1'
    ])
    const nextPage = await client.recentConversations({
      cursor: 'cursor-1', limit: 30, start: '2026-12-20 20:00:00', end: '2026-12-23 20:00:00'
    })
    expect(nextPage).toMatchObject({ ok: true, value: { window: { start: '2026-12-20 20:00:00', end: '2026-12-23 20:00:00' } } })
    expect(calls.filter((item) => item.args.includes('list-all')).at(-1)?.args).toEqual([
      'chat', 'message', 'list-all', '--start', '2026-12-20 20:00:00', '--end', '2026-12-23 20:00:00',
      '--limit', '30', '--cursor', 'cursor-1', '--format', 'json', '--profile', 'corp:1'
    ])
    await expect(client.recentConversations({ start: 'bad', end: '2026-12-23 20:00:00' })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    await expect(client.unreadConversations({ count: 999 })).resolves.toEqual({ ok: true, value: { items: [{ id: 'cid-1', name: '发布群' }] } })
    const unreadCall = calls.find((item) => item.args.includes('+unread-chats'))
    expect(unreadCall?.args).toEqual(['chat', '+unread-chats', '--count', '50', '--format', 'json', '--profile', 'corp:1'])
    await expect(client.mentions()).resolves.toMatchObject({
      ok: true,
      value: { items: [{ conversationId: 'cid-1', conversationName: '发布群', messageId: 'm1', senderName: '张三', text: '@鲍炳江 看下' }] }
    })
    const mentionCall = calls.find((item) => item.args.includes('+at-me'))
    expect(mentionCall?.args).toEqual(['chat', '+at-me', '--days', '7', '--limit', '50', '--format', 'json', '--profile', 'corp:1'])
  })

  it('searches all conversation names and messages with bounded windows', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1' })
    const calls: RunDwsOptions[] = []
    const now = new Date('2026-12-23T20:00:00+08:00')
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      now: () => now,
      runner: scriptedRunner((options) => {
        if (options.args[0] === 'auth') return readyAuth
        if (options.args.includes('+conversation-list')) {
          return {
            ok: true,
            value: {
              conversations: [
                { openConversationId: 'cid-1', conversationName: '发布群' },
                { openConversationId: 'cid-2', conversationName: '其他群' }
              ]
            },
            stdout: ''
          }
        }
        if (options.args.includes('search')) {
          return {
            ok: true,
            value: {
              result: {
                conversationMessagesList: [{
                  title: '发布群', openConversationId: 'cid-1',
                  messages: [{ openMessageId: 'm1', sender: '张三', content: '今晚发布', createTime: '2026-12-23 10:00:00' }]
                }],
                hasMore: false
              }
            },
            stdout: ''
          }
        }
        return { ok: false, error: { code: 'command_failed', message: 'unexpected' } }
      }, calls)
    })
    await expect(client.searchConversations({ query: '发布', limit: 10 })).resolves.toEqual({
      ok: true, value: { items: [{ id: 'cid-1', name: '发布群' }], truncated: false }
    })
    await expect(client.searchConversations({ query: '群', limit: 1 })).resolves.toEqual({
      ok: true, value: { items: [{ id: 'cid-1', name: '发布群' }], truncated: true }
    })
    await expect(client.searchConversations({ query: '群', limit: 2 })).resolves.toEqual({
      ok: true,
      value: { items: [{ id: 'cid-1', name: '发布群' }, { id: 'cid-2', name: '其他群' }], truncated: false }
    })
    await expect(client.searchConversations({ query: '   ' })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    expect(calls.find((item) => item.args.includes('+conversation-list'))?.args).toEqual([
      'chat', '+conversation-list', '--limit', '100', '--format', 'json', '--profile', 'corp:1'
    ])
    await expect(client.searchMessages({ query: '发布', days: 3, limit: 10 })).resolves.toEqual({
      ok: true,
      value: {
        items: [{ conversationId: 'cid-1', conversationName: '发布群', messageId: 'm1', senderName: '张三', at: '2026-12-23 10:00', text: '今晚发布' }],
        hasMore: false
      }
    })
    const searchCall = calls.find((item) => item.args.includes('search'))
    expect(searchCall?.args).toEqual([
      'chat', 'message', 'search', '--query', '发布',
      '--start', expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/),
      '--end', expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/),
      '--limit', '10', '--format', 'json', '--profile', 'corp:1'
    ])
    const startArg = searchCall!.args[searchCall!.args.indexOf('--start') + 1]!
    const endArg = searchCall!.args[searchCall!.args.indexOf('--end') + 1]!
    expect(Date.parse(endArg)).toBe(now.getTime())
    expect(Date.parse(startArg)).toBe(now.getTime() - 3 * 24 * 60 * 60 * 1000)
    await expect(client.searchMessages({ query: '   ' })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
  })

  it('downloads images into the bounded media cache and reuses the cached file', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1' })
    const calls: RunDwsOptions[] = []
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      runner: scriptedRunner(async (options) => {
        if (options.args[0] === 'auth') return readyAuth
        const output = options.args[options.args.indexOf('--output') + 1]!
        await writeFile(output, Buffer.from([1, 2, 3]))
        return { ok: true, value: {}, stdout: '' }
      }, calls)
    })
    const first = await client.image({ conversationId: 'cid-1', messageId: 'm1', mediaId: 'media-1', name: '../../evil.png' })
    expect(first).toEqual({ ok: true, value: { dataUrl: 'data:image/png;base64,AQID' } })
    const downloadCall = calls.find((item) => item.args.includes('download-media'))
    const output = downloadCall?.args[downloadCall.args.indexOf('--output') + 1]!
    expect(output.startsWith(join(dir, 'dingtalk-media') + '/')).toBe(true)
    expect(output).not.toContain('evil')
    expect(downloadCall?.args).toEqual(expect.arrayContaining([
      'chat', 'message', 'download-media', '--type', 'mediaId', '--resource-id', 'media-1',
      '--message-id', 'm1', '--open-conversation-id', 'cid-1', '--format', 'json', '--profile', 'corp:1'
    ]))

    const second = await client.image({ conversationId: 'cid-1', messageId: 'm1', mediaId: 'media-1', name: '../../evil.png' })
    expect(second.ok).toBe(true)
    expect(calls.filter((item) => item.args.includes('download-media'))).toHaveLength(1)
  })

  it('downloads file attachments on demand and rejects malformed requests', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1' })
    const calls: RunDwsOptions[] = []
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      runner: scriptedRunner(async (options) => {
        if (options.args[0] === 'auth') return readyAuth
        const output = options.args[options.args.indexOf('--output') + 1]!
        await writeFile(output, Buffer.from([7, 8, 9, 10]))
        return { ok: true, value: {}, stdout: '' }
      }, calls)
    })
    const result = await client.downloadAttachment({
      conversationId: 'cid-1', messageId: 'm1', mediaId: 'media-file', name: '../../evil.txt', kind: 'file'
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.path.startsWith(join(dir, 'dingtalk-media') + '/')).toBe(true)
    expect(result.value.path.endsWith('.txt')).toBe(true)
    expect(result.value.path).not.toContain('evil')
    expect(result.value.size).toBe(4)
    expect(calls.find((item) => item.args.includes('download-media'))?.args).toEqual(expect.arrayContaining([
      'chat', 'message', 'download-media', '--resource-id', 'media-file', '--message-id', 'm1', '--open-conversation-id', 'cid-1'
    ]))
    await expect(client.downloadAttachment(null as never)).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    await expect(client.quote({
      conversationId: 'cid-1',
      conversationName: '群',
      messages: [{ id: 'm1', senderName: '甲', at: '2026-12-22 10:00', text: '', attachments: [null as never] }]
    })).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
  })

  it('treats malformed Agent read values as off and missing values as on', async () => {
    const malformed = await userDataWithConfig({ profile: 'corp:1', agentRead: 'false' })
    const malformedClient = new DingTalkClient({
      userData: malformed,
      resolveBinary: fakeBinary,
      runner: async (options) => options.args[0] === 'auth' ? readyAuth : { ok: true, value: {}, stdout: '' }
    })
    await expect(malformedClient.status()).resolves.toMatchObject({ state: 'ready', agentRead: false })
    const legacy = await userDataWithConfig({ profile: 'corp:1' })
    const legacyClient = new DingTalkClient({
      userData: legacy,
      resolveBinary: fakeBinary,
      runner: async (options) => options.args[0] === 'auth' ? readyAuth : { ok: true, value: {}, stdout: '' }
    })
    await expect(legacyClient.status()).resolves.toMatchObject({ state: 'ready', agentRead: true })
  })

  it('defaults Agent read to on and persists an explicit opt-out', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1', channel: 'chan-1' })
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      runner: async (options) => options.args[0] === 'auth' ? readyAuth : { ok: true, value: {}, stdout: '' }
    })
    await expect(client.status()).resolves.toMatchObject({ state: 'ready', agentRead: true })
    await expect(client.setAgentRead(false)).resolves.toEqual({ ok: true, value: { agentRead: false } })
    await expect(client.status()).resolves.toMatchObject({ state: 'ready', agentRead: false })
    const saved = JSON.parse(await readFile(join(dir, 'dingtalk.json'), 'utf8'))
    expect(saved).toEqual({ profile: 'corp:1', channel: 'chan-1', agentRead: false })
    await expect(client.setAgentRead(true)).resolves.toEqual({ ok: true, value: { agentRead: true } })
    await expect(client.status()).resolves.toMatchObject({ state: 'ready', agentRead: true })
    await expect(client.setAgentRead('yes' as never)).resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
  })

  it('rejects unsupported image extensions instead of treating them as PNG', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1' })
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      runner: async (options) => options.args[0] === 'auth' ? readyAuth : { ok: true, value: {}, stdout: '' }
    })
    await expect(client.image({ conversationId: 'cid-1', messageId: 'm1', mediaId: 'media-1', name: 'shot.heic' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'invalid_input', message: '当前不支持预览该图片格式' } })
    const quoted = await client.quote({
      conversationId: 'cid-1', conversationName: '群',
      messages: [{
        id: 'm1', senderName: '甲', at: '2026-12-22 10:00', text: '',
        attachments: [{ kind: 'image', id: 'img-1', name: 'shot.heic', mimeType: '', mediaId: 'media-1', size: 10 }]
      }]
    })
    expect(quoted.ok && quoted.value.failures).toEqual([{ name: 'shot.heic', message: '当前输入框不支持该图片格式' }])
  })

  it('rejects quoted text beyond the total character cap', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1' })
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      runner: async (options) => options.args[0] === 'auth' ? readyAuth : { ok: true, value: {}, stdout: '' }
    })
    const result = await client.quote({
      conversationId: 'cid-1', conversationName: '群',
      messages: [{ id: 'm1', senderName: '甲', at: '2026-12-22 10:00', text: 'x'.repeat(DINGTALK_LIMITS.quoteChars + 1), attachments: [] }]
    })
    expect(result).toMatchObject({ ok: false, error: { code: 'too_large' } })
  })

  it('prunes expired and oversized media cache entries', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'scry-dingtalk-cache-'))
    tempDirs.push(dir)
    const now = Date.now()
    await writeFile(join(dir, 'expired.bin'), Buffer.alloc(2))
    await writeFile(join(dir, 'old.bin'), Buffer.alloc(4))
    await writeFile(join(dir, 'new.bin'), Buffer.alloc(4))
    const expiredAt = new Date(now - 8 * 24 * 60 * 60 * 1000)
    const oldAt = new Date(now - 2 * 60 * 60 * 1000)
    await utimes(join(dir, 'expired.bin'), expiredAt, expiredAt)
    await utimes(join(dir, 'old.bin'), oldAt, oldAt)
    await pruneMediaCache(dir, { maxBytes: 5, ttlMs: 7 * 24 * 60 * 60 * 1000, now })
    expect((await readdir(dir)).sort()).toEqual(['new.bin'])
  })

  it('rejects invalid input and maps oversized downloads', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1' })
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      runner: async (options) => {
        if (options.args[0] === 'auth') return readyAuth
        const output = options.args[options.args.indexOf('--output') + 1]!
        await writeFile(output, Buffer.alloc(1024))
        return { ok: true, value: {}, stdout: '' }
      }
    })
    await expect(client.image({ conversationId: '', messageId: 'm', mediaId: 'x', name: 'a.png' }))
      .resolves.toMatchObject({ ok: false, error: { code: 'invalid_input' } })
    const quote: DingTalkQuoteRequest = {
      conversationId: 'cid-1',
      conversationName: '群',
      messages: [{ id: 'm1', senderName: '甲', at: '2026-12-22 10:00', text: '', attachments: [
        { kind: 'file', id: 'a1', name: 'big.bin', ext: 'BIN', size: 21 * 1024 * 1024, mediaId: 'media-1' }
      ] }]
    }
    const result = await client.quote(quote)
    expect(result.ok && result.value.failures).toEqual([{ name: 'big.bin', message: '超过单次引用上限，未下载' }])
  })

  it('reports unsupported and oversized quoted images instead of silently dropping them', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1' })
    const calls: RunDwsOptions[] = []
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      runner: scriptedRunner((options) => options.args[0] === 'auth'
        ? readyAuth
        : { ok: true, value: {}, stdout: '' }, calls)
    })
    const result = await client.quote({
      conversationId: 'cid-1',
      conversationName: '发布群',
      messages: [{
        id: 'm1',
        senderName: '甲',
        at: '2026-12-22 10:00',
        text: '',
        attachments: [
          { kind: 'image', id: 'bmp', name: 'shot.bmp', mimeType: 'image/bmp', size: 10, mediaId: 'media-bmp' },
          { kind: 'image', id: 'large', name: 'large.png', mimeType: 'image/png', size: DINGTALK_LIMITS.quoteImageBytes + 1, mediaId: 'media-large' }
        ]
      }]
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.images).toEqual([])
    expect(result.value.failures).toEqual([
      { name: 'shot.bmp', message: '当前输入框不支持该图片格式' },
      { name: 'large.png', message: '图片超过单次引用大小上限，未下载' }
    ])
    expect(result.value.text).toContain('未下载：shot.bmp（当前输入框不支持该图片格式）')
    expect(result.value.text).toContain('未下载：large.png（图片超过单次引用大小上限，未下载）')
    expect(calls.some((item) => item.args.includes('download-media'))).toBe(false)
  })

  it('formats quote text and bundles downloaded files and images', async () => {
    const dir = await userDataWithConfig({ profile: 'corp:1' })
    const calls: RunDwsOptions[] = []
    const client = new DingTalkClient({
      userData: dir,
      resolveBinary: fakeBinary,
      runner: scriptedRunner(async (options) => {
        if (options.args[0] === 'auth') return readyAuth
        const output = options.args[options.args.indexOf('--output') + 1]!
        const name = options.args[options.args.indexOf('--resource-id') + 1]
        await writeFile(output, Buffer.from(name === 'media-1' ? [1, 2, 3] : [4, 5]))
        return { ok: true, value: {}, stdout: '' }
      }, calls)
    })
    const result = await client.quote({
      conversationId: 'cid-1',
      conversationName: '发布群',
      messages: [
        {
          id: 'm1',
          senderName: '李四',
          at: '2026-12-22 10:30',
          text: '看下这张图',
          attachments: [{ kind: 'image', id: 'img-1', name: 'shot.png', mimeType: 'image/png', mediaId: 'media-1', size: 3 }]
        },
        {
          id: 'm2',
          senderName: '王五',
          at: '2026-12-22 10:31',
          text: '方案在这里',
          attachments: [
            { kind: 'file', id: 'file-1', name: '方案.pdf', ext: 'PDF', size: 2, mediaId: 'media-2' },
            { kind: 'file', id: 'file-2', name: '无媒体.txt', ext: 'TXT', size: 1 }
          ]
        }
      ]
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.text).toContain('[钉钉消息] 发布群')
    expect(result.value.text).toContain('2026-12-22 10:30 李四：看下这张图')
    expect(result.value.text).toContain('附件：shot.png（图片）')
    expect(result.value.text).toContain('附件：方案.pdf（文件，2 B）、无媒体.txt（文件，1 B）')
    expect(result.value.text).toContain('文件已下载：')
    expect(result.value.text).toContain('未下载：无媒体.txt（缺少可下载的媒体标识）')
    expect(result.value.images).toEqual([
      { attachmentId: 'img-1', name: 'shot.png', mimeType: 'image/png', dataBase64: 'AQID', size: 3 }
    ])
    expect(result.value.failures).toEqual([{ name: '无媒体.txt', message: '缺少可下载的媒体标识' }])
  })
})
