import type { DingTalkAttachmentRequest, DingTalkImageRequest, DingTalkQuoteRequest } from '../../shared/dingtalk'
import type { TrustedRegistrar } from './agent-runtime-ipc'
import { DingTalkClient } from '../dingtalk/client'

/** The DingTalk surface runs in main: it owns `dws` execution and the bounded media cache. */
export function registerDingTalkHandlers(handleTrusted: TrustedRegistrar, userData: string): void {
  const client = new DingTalkClient({ userData })
  handleTrusted('dingtalk:status', () => client.status())
  handleTrusted('dingtalk:setAgentRead', (_event, enabled: boolean) => client.setAgentRead(enabled))
  handleTrusted('dingtalk:conversations', (_event, input?: { cursor?: number; limit?: number }) => client.conversations(input ?? {}))
  handleTrusted('dingtalk:recentConversations', (_event, input?: { cursor?: string; limit?: number; start?: string; end?: string }) => client.recentConversations(input ?? {}))
  handleTrusted('dingtalk:unreadConversations', (_event, input?: { count?: number }) => client.unreadConversations(input ?? {}))
  handleTrusted('dingtalk:mentions', (_event, input?: { days?: number; limit?: number }) => client.mentions(input ?? {}))
  handleTrusted('dingtalk:searchConversations', (_event, input: { query: string; limit?: number }) => client.searchConversations(input))
  handleTrusted('dingtalk:searchMessages', (_event, input: { query: string; days?: number; limit?: number }) => client.searchMessages(input))
  handleTrusted('dingtalk:messages', (_event, input: { conversationId: string; kind?: 'group' | 'direct'; limit?: number; before?: string }) => client.messages(input))
  handleTrusted('dingtalk:image', (_event, input: DingTalkImageRequest) => client.image(input))
  handleTrusted('dingtalk:downloadAttachment', (_event, input: DingTalkAttachmentRequest) => client.downloadAttachment(input))
  handleTrusted('dingtalk:quote', (_event, input: DingTalkQuoteRequest) => client.quote(input))
}
