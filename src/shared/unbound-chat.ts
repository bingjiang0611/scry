export const UNBOUND_CHAT_CWD = 'scry:unbound'

export const UNBOUND_DIRECTORY_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/

export function conversationProject(cwd: string): string | null {
  const parts = cwd.split('/')
  return parts.at(-2) === 'unbound-chats' && UNBOUND_DIRECTORY_NAME.test(parts.at(-1)!) ? null : cwd
}
