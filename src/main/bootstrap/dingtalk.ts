import type { DingTalkAttachmentRequest, DingTalkImageRequest, DingTalkQuoteRequest } from '../../shared/dingtalk'
import type { TrustedRegistrar } from './agent-runtime-ipc'
import { DingTalkClient } from '../dingtalk/client'

/** The DingTalk surface runs in main: it owns `dws` execution and the bounded media cache. */
export function registerDingTalkHandlers(handleTrusted: TrustedRegistrar, userData: string): void {
  const client = new DingTalkClient({ userData })
  handleTrusted('dingtalk:status', () => client.status())
  handleTrusted('dingtalk:setAgentRead', (_event, enabled: boolean) => client.setAgentRead(enabled))
  handleTrusted('dingtalk:conversations', (_event, input?: { cursor?: number; limit?: number }) => client.conversations(input ?? {}))
  handleTrusted('dingtalk:messages', (_event, input: { conversationId: string; kind: 'group' | 'direct'; limit?: number }) => client.messages(input))
  handleTrusted('dingtalk:image', (_event, input: DingTalkImageRequest) => client.image(input))
  handleTrusted('dingtalk:downloadAttachment', (_event, input: DingTalkAttachmentRequest) => client.downloadAttachment(input))
  handleTrusted('dingtalk:quote', (_event, input: DingTalkQuoteRequest) => client.quote(input))
}
