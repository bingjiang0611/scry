import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { lstat, realpath, rm } from 'node:fs/promises'
import { conversationIdPattern } from './conversation-schema'
import type { Conversation } from '../shared/conversation'

export interface HistoryMessage {
  ref: Conversation['turns'][number]['items'][number]
  providerId: string
  nativeSessionId?: string
  providerTurnId?: string
  ordinal: number
  role: 'user' | 'assistant'
  status: string
  delivery: string
  text: string
}

const hash = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

export function conversationHistoryRoot(userData: string, conversation: Pick<Conversation, 'id' | 'cwd'>): string {
  return join(userData, 'conversation-history-v1', hash(JSON.stringify([conversation.id, conversation.cwd])))
}

export async function deleteConversationHistory(userData: string, conversation: Pick<Conversation, 'id' | 'cwd'>): Promise<void> {
  const history = conversationHistoryRoot(userData, conversation)
  await removeTree(userData, [dirname(history), history])
  if (!conversationIdPattern.test(conversation.id)) return
  const base = join(userData, 'open-artifacts')
  const projects = join(base, 'projects')
  await removeTree(userData, [base, projects, join(projects, conversation.id)])
}

async function removeTree(userData: string, paths: [string, ...string[]]) {
  let parent = await realpath(userData)
  for (const path of paths) {
    try {
      const info = await lstat(path)
      if (!info.isDirectory() || info.isSymbolicLink() || dirname(await realpath(path)) !== parent) throw new Error('会话数据目录不是受控普通目录，拒绝删除')
      parent = await realpath(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
  }
  await rm(parent, { recursive: true, force: true })
}
