import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Machine-local settings; never committed and never holds DingTalk tokens. */
export interface DingTalkConfig {
  profile?: string
  channel?: string
  binary?: string
}

export function dingTalkConfigPath(userData: string): string {
  return join(userData, 'dingtalk.json')
}

export async function readDingTalkConfig(userData: string): Promise<DingTalkConfig> {
  let raw: string
  try {
    raw = await readFile(dingTalkConfigPath(userData), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('dingtalk.json 不是合法的 JSON')
  }
  if (!parsed || typeof parsed !== 'object') return {}
  const record = parsed as Record<string, unknown>
  const pick = (key: string): string | undefined => {
    const value = record[key]
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
  }
  return {
    ...(pick('profile') ? { profile: pick('profile') } : {}),
    ...(pick('channel') ? { channel: pick('channel') } : {}),
    ...(pick('binary') ? { binary: pick('binary') } : {})
  }
}
