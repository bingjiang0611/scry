import { createHash, randomUUID } from 'node:crypto'
import { constants, readdirSync, renameSync } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join, relative, sep } from 'node:path'
import { parseArtifactInput, type ArtifactInput, type ArtifactRef, type ArtifactVersion } from '../shared/artifacts'
import { conversationAttentionKey } from '../shared/session-attention'
import { conversationHistoryRoot } from './conversation-history-content'
import { conversationIdPattern } from './conversation-schema'
import { withFileLock } from './catalog-file-lock'
import { checkedPath } from './workspace-files'

const maxFile = 8 * 1024 * 1024
const maxVersion = 16 * 1024 * 1024
const digest = (text: string) => createHash('sha256').update(text).digest('hex')

async function directory(userData: string, id: string, cwd: string, create = false): Promise<string | null> {
  if (!conversationIdPattern.test(id)) throw new Error('作品需要关联到有效的 Scry 会话')
  const history = conversationHistoryRoot(userData, { id, cwd })
  let parent = await realpath(userData)
  for (const path of [dirname(history), history, join(history, 'artifacts')]) {
    if (create) {
      try { await mkdir(path, { mode: 0o700 }) }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
    }
    try {
      const canonical = await realpath(path)
      if (!(await lstat(path)).isDirectory() || dirname(canonical) !== parent) throw new Error('作品目录无效')
      parent = canonical
    } catch (error) {
      if (!create && (error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }
  return parent
}

async function bytes(path: string, limit = maxFile): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    if (!stat.isFile() || stat.size < 1 || stat.size > limit) throw new Error('作品必须是非空普通文件，单个文件不超过 8 MiB')
    const buffer = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset)
      if (!bytesRead) throw new Error('发布时文件已变化，请重新发布')
      offset += bytesRead
    }
    const end = await handle.stat()
    if (end.size !== stat.size || end.mtimeMs !== stat.mtimeMs) throw new Error('发布时文件已变化，请重新发布')
    return buffer
  } finally { await handle.close() }
}

function imageType(buffer: Buffer, path: string): string {
  const type = extname(path).slice(1).toLowerCase().replace(/^jpg$/, 'jpeg')
  const prefix = buffer.subarray(0, 12).toString('latin1')
  if ((type === 'png' && prefix.startsWith('\x89PNG\r\n\x1a\n')) ||
    (type === 'jpeg' && prefix.startsWith('\xff\xd8\xff')) ||
    (type === 'gif' && /^GIF8[79]a/.test(prefix)) ||
    (type === 'webp' && prefix.startsWith('RIFF') && prefix.endsWith('WEBP'))) return type
  throw new Error('图片内容与格式不匹配')
}

function textContent(buffer: Buffer): string {
  if (buffer.includes(0)) throw new Error('作品内容不是文本')
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
}

interface Manifest {
  input: ArtifactInput
  createdAt: number
  runId: string | null
  size: number
}

async function metadata(dir: string, versionId: string) {
  if (typeof versionId !== 'string' || !conversationIdPattern.test(versionId)) throw new Error('版本 ID 无效')
  const path = join(dir, versionId)
  if (!(await lstat(path)).isDirectory()) throw new Error('作品版本目录无效')
  const raw: Manifest = JSON.parse((await bytes(join(path, 'version.json'), 96 * 1024)).toString('utf8'))
  const input = parseArtifactInput(raw.input)
  const { createdAt, runId, size } = raw
  if (!input.artifactId || !Number.isSafeInteger(createdAt) || (runId !== null && typeof runId !== 'string') ||
    !Number.isSafeInteger(size) || size <= 0 || size > maxVersion) throw new Error('作品版本记录无效')
  const version: ArtifactVersion = { ...input, artifactId: input.artifactId, versionId, createdAt, runId }
  return { version, size }
}

async function index(dir: string) {
  const ids = (await readdir(dir)).filter(id => conversationIdPattern.test(id))
  const records: Awaited<ReturnType<typeof metadata>>[] = []
  for (let offset = 0; offset < ids.length; offset += 16) {
    records.push(...await Promise.all(ids.slice(offset, offset + 16).map(id => metadata(dir, id))))
  }
  return records.sort((a, b) => b.version.createdAt - a.version.createdAt || b.version.versionId.localeCompare(a.version.versionId))
}

export async function listArtifacts(userData: string, id: string, cwd: string): Promise<ArtifactVersion[]> {
  const dir = await directory(userData, id, cwd)
  return dir ? (await index(dir)).map(record => record.version) : []
}

export async function publishArtifact(userData: string, sessionKey: string, cwd: string, value: ArtifactInput, runId: string | null): Promise<ArtifactVersion> {
  const id = sessionKey.slice(conversationAttentionKey('').length)
  if (sessionKey !== conversationAttentionKey(id)) throw new Error('请在 Scry 托管会话中发布作品')
  const input = parseArtifactInput(value)
  const dir = await directory(userData, id, cwd, true)
  if (!dir) throw new Error('无法创建作品目录')
  let records = await index(dir)
  const prior = records.find(({ version }) => input.artifactId
    ? version.artifactId === input.artifactId
    : version.title === input.title && version.kind === input.kind)
  if (input.artifactId && prior?.version.kind !== input.kind) throw new Error('当前会话没有该类型的作品')
  const artifactId = prior?.version.artifactId ?? digest(JSON.stringify([sessionKey, input.kind, input.title]))
  const paths = input.kind === 'design' ? input.frames.map(frame => frame.path) : [input.path]
  const versionId = randomUUID()
  const staging = join(dir, '.' + versionId)
  await mkdir(staging, { mode: 0o700 })
  try {
    let size = 0
    for (const path of new Set(paths)) {
      const target = await checkedPath(cwd, path)
      if (relative(target.root, target.realPath).split(sep).some(part => part.startsWith('.')) ||
        extname(target.realPath).toLowerCase() !== extname(path).toLowerCase()) throw new Error('不支持隐藏文件或格式不符的链接')
      const buffer = await bytes(target.realPath)
      size += buffer.length
      if (size > maxVersion) throw new Error('每次发布的作品不能超过 16 MiB')
      if (input.kind === 'image') imageType(buffer, path)
      else textContent(buffer)
      await writeFile(join(staging, digest(path)), buffer, { mode: 0o600 })
    }
    // Versions are append-only. Only the count comparison and rename need a cross-process lock.
    for (;;) {
      const used = records.reduce((sum, record) => sum + record.size, 0)
      if (used + size > 256 * 1024 * 1024 || records.length >= 256) throw new Error('会话作品已达 256 MiB 或 256 个版本上限')
      const createdAt = Math.max(Date.now(), (records[0]?.version.createdAt ?? 0) + 1)
      const manifest: Manifest = { input: { ...input, artifactId }, createdAt, runId, size }
      await writeFile(join(staging, 'version.json'), JSON.stringify(manifest), { mode: 0o600 })
      const committed = withFileLock(join(dir, '.publish'), () => {
        if (readdirSync(dir).filter(name => conversationIdPattern.test(name)).length !== records.length) return false
        renameSync(staging, join(dir, versionId))
        return true
      })
      if (committed) return { ...input, artifactId, versionId, createdAt, runId }
      records = await index(dir)
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
}

export async function readArtifact(userData: string, cwd: string, ref: ArtifactRef) {
  const dir = await directory(userData, ref.conversationId, cwd)
  if (!dir) throw new Error('会话中没有作品')
  const { version } = await metadata(dir, ref.versionId)
  const index = ref.frame ?? 0
  if (!Number.isInteger(index) || (version.kind !== 'design' && index !== 0)) throw new Error('画板编号无效')
  const path = version.kind === 'design' ? version.frames[index]?.path : version.path
  if (!path) throw new Error('找不到该画板')
  const buffer = await bytes(join(dir, version.versionId, digest(path)))
  const content = version.kind === 'image'
    ? 'data:image/' + imageType(buffer, path) + ';base64,' + buffer.toString('base64')
    : textContent(buffer)
  return { kind: version.kind, content, size: version.kind === 'design' ? version.frames[index] : undefined }
}
