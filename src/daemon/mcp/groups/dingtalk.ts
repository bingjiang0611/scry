import type { DingTalkResult } from '../../../shared/dingtalk'
import { DingTalkClient } from '../../../main/dingtalk/client'
import type { ToolGroup } from '../tool-group'
import { toolError, toolText } from './tool-result'

export const DINGTALK_GROUP = 'dingtalk.read'
const SEARCH_MAX_PAGES = 5

export interface DingTalkReadTools {
  conversations: DingTalkClient['conversations']
  recentConversations: DingTalkClient['recentConversations']
  messages: DingTalkClient['messages']
  downloadAttachment: DingTalkClient['downloadAttachment']
}

interface ConversationMatch {
  id: string
  name: string
  kind?: 'group' | 'direct'
  preview: string
  lastSender?: string
  time: string
  unread: boolean
  mention: boolean
}

function stringArg(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed && trimmed.length <= max ? trimmed : undefined
}

function limitArg(value: unknown, fallback: number, max: number): number | undefined {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) return undefined
  return value
}

function fail<T>(result: Extract<DingTalkResult<T>, { ok: false }>) {
  return toolError(result.error.code, result.error.message)
}

export function createDingTalkGroup(userDataDir: string, client: DingTalkReadTools = new DingTalkClient({ userData: userDataDir })): ToolGroup {
  return {
    id: DINGTALK_GROUP,
    schemaVersion: 1,
    access: 'read',
    providers: {},
    limits: { perRun: 30, perMinute: 15, maxConcurrent: 2, timeoutMs: 60_000 },
    tools: [
      {
        name: 'scry_dingtalk_search_conversations',
        description: 'Search read-only DingTalk conversations visible to the signed-in dws profile (recent activity plus a scan of up to 500 conversation names). Returns conversation ids, names, kinds, latest message previews and times; use the id with scry_dingtalk_read_messages.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            query: { type: 'string', maxLength: 200 },
            limit: { type: 'integer', minimum: 1, maximum: 50 }
          }
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
      },
      {
        name: 'scry_dingtalk_read_messages',
        description: 'Read recent messages (up to 50) from one DingTalk conversation identified by scry_dingtalk_search_conversations. Returns sender, time, text, quoted message, reactions and attachment metadata. Attachments are downloaded only by scry_dingtalk_download_attachment.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['conversationId'],
          properties: {
            conversationId: { type: 'string', maxLength: 512 },
            kind: { type: 'string', enum: ['group', 'direct'] },
            limit: { type: 'integer', minimum: 1, maximum: 50 }
          }
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
      },
      {
        name: 'scry_dingtalk_download_attachment',
        description: 'Download one DingTalk attachment into the app media cache directory and return its local path and size. Use mediaId from scry_dingtalk_read_messages. Only files up to 20 MB are accepted.',
        inputSchema: {
          type: 'object',
          additionalProperties: false,
          required: ['conversationId', 'messageId', 'mediaId', 'name', 'kind'],
          properties: {
            conversationId: { type: 'string', maxLength: 512 },
            messageId: { type: 'string', maxLength: 512 },
            mediaId: { type: 'string', maxLength: 512 },
            name: { type: 'string', maxLength: 255 },
            kind: { type: 'string', enum: ['image', 'file'] }
          }
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
      }
    ],
    async handle({ tool, args }) {
      const input = args && typeof args === 'object' && !Array.isArray(args) ? args as Record<string, unknown> : {}
      if (tool === 'scry_dingtalk_search_conversations') {
        const rawQuery = input.query
        if (rawQuery !== undefined && (typeof rawQuery !== 'string' || rawQuery.length > 200)) {
          return toolError('invalid_input', 'query must be a string of at most 200 characters')
        }
        const limit = limitArg(input.limit, 20, 50)
        if (limit === undefined) return toolError('invalid_input', 'limit must be an integer between 1 and 50')
        const query = typeof rawQuery === 'string' ? rawQuery.trim().toLowerCase() : ''
        const matched = new Map<string, ConversationMatch>()
        const matches = (conversation: ConversationMatch): boolean => !query ||
          conversation.name.toLowerCase().includes(query) ||
          conversation.preview.toLowerCase().includes(query) ||
          (conversation.lastSender ?? '').toLowerCase().includes(query)
        let complete = false
        const recent = await client.recentConversations({ limit: 50 })
        const recentUnavailable = !recent.ok
        const recentTruncated = recent.ok && recent.value.nextCursor !== null
        if (recent.ok) {
          for (const conversation of recent.value.items) {
            if (matches(conversation)) matched.set(conversation.id, conversation)
          }
        }
        let cursor: number | undefined
        let listError: Extract<Awaited<ReturnType<DingTalkReadTools['conversations']>>, { ok: false }>['error'] | undefined
        for (let page = 0; page < SEARCH_MAX_PAGES; page += 1) {
          const result = await client.conversations({ limit: 100, ...(cursor !== undefined ? { cursor } : {}) })
          if (!result.ok) { listError = result.error; break }
          for (const conversation of result.value.items) {
            if (!matched.has(conversation.id) && matches(conversation)) {
              matched.set(conversation.id, conversation)
            }
          }
          if (result.value.nextCursor === null) {
            complete = true
            break
          }
          cursor = result.value.nextCursor
        }
        if (matched.size === 0 && listError) {
          return toolError(listError.code, listError.message)
        }
        const conversations = [...matched.values()]
        return toolText({
          conversations: conversations.slice(0, limit),
          total: conversations.length,
          truncated: conversations.length > limit || !complete || recentUnavailable || recentTruncated,
          recentUnavailable
        })
      }
      if (tool === 'scry_dingtalk_read_messages') {
        const conversationId = stringArg(input.conversationId, 512)
        if (!conversationId) return toolError('invalid_input', 'conversationId is required')
        if (input.kind !== undefined && input.kind !== 'group' && input.kind !== 'direct') {
          return toolError('invalid_input', 'kind must be group or direct')
        }
        const limit = limitArg(input.limit, 30, 50)
        if (limit === undefined) return toolError('invalid_input', 'limit must be an integer between 1 and 50')
        const result = await client.messages({ conversationId, ...(input.kind !== undefined ? { kind: input.kind } : {}), limit })
        if (!result.ok) return fail(result)
        return toolText({ conversationId, messages: result.value.items, hasMore: result.value.hasMore })
      }
      if (tool === 'scry_dingtalk_download_attachment') {
        const conversationId = stringArg(input.conversationId, 512)
        const messageId = stringArg(input.messageId, 512)
        const mediaId = stringArg(input.mediaId, 512)
        const name = stringArg(input.name, 255)
        if (!conversationId || !messageId || !mediaId || !name) return toolError('invalid_input', 'conversationId, messageId, mediaId and name are required')
        if (input.kind !== 'image' && input.kind !== 'file') return toolError('invalid_input', 'kind must be image or file')
        const result = await client.downloadAttachment({ conversationId, messageId, mediaId, name, kind: input.kind })
        if (!result.ok) return fail(result)
        return toolText({ path: result.value.path, size: result.value.size })
      }
      return toolError('invalid_request', `unknown tool: ${tool}`)
    }
  }
}
