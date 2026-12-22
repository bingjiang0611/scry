import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Machine-local settings; never committed and never holds DingTalk tokens. */
export interface DingTalkConfig {
  profile?: string
  channel?: string
  binary?: string
  /** `auto` retries ENTERPRISE_NOT_AUTHORIZED through Codex's trusted host chain; `direct` never bridges. */
  bridge?: 'auto' | 'codex' | 'direct'
  /** Explicit opt-in before DingTalk read tools are issued to Agent sessions. */
  agentRead?: boolean
}

export function dingTalkConfigPath(userData: string): string {
  return join(userData, 'dingtalk.json')
}

async function readRawDingTalkConfig(userData: string): Promise<Record<string, unknown>> {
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
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
}

export async function readDingTalkConfig(userData: string): Promise<DingTalkConfig> {
  const record = await readRawDingTalkConfig(userData)
  const pick = (key: string): string | undefined => {
    const value = record[key]
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
  }
  const bridge = record.bridge === 'auto' || record.bridge === 'codex' || record.bridge === 'direct' ? record.bridge : undefined
  return {
    ...(pick('profile') ? { profile: pick('profile') } : {}),
    ...(pick('channel') ? { channel: pick('channel') } : {}),
    ...(pick('binary') ? { binary: pick('binary') } : {}),
    ...(bridge ? { bridge } : {}),
    ...(record.agentRead === true ? { agentRead: true } : {})
  }
}

const agentReadQueues = new Map<string, Promise<void>>()

export async function setDingTalkAgentRead(userData: string, agentRead: boolean): Promise<void> {
  const previous = agentReadQueues.get(userData) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(async () => {
    const record = await readRawDingTalkConfig(userData)
    const target = dingTalkConfigPath(userData)
    const temp = `${target}.${process.pid}.${randomUUID()}.tmp`
    await mkdir(userData, { recursive: true, mode: 0o700 })
    try {
      await writeFile(temp, `${JSON.stringify({ ...record, agentRead }, null, 2)}\n`, { mode: 0o600 })
      await rename(temp, target)
    } catch (error) {
      await unlink(temp).catch(() => undefined)
      throw error
    }
  })
  agentReadQueues.set(userData, next)
  try {
    await next
  } finally {
    if (agentReadQueues.get(userData) === next) agentReadQueues.delete(userData)
  }
}
