import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { conversationAttentionKey } from '../shared/session-attention'
import { parseArtifactInput, type ArtifactInput } from '../shared/artifacts'
import { conversationHistoryRoot, deleteConversationHistory } from './conversation-history-content'
import { listArtifacts, publishArtifact, readArtifact } from './artifact-store'

let root: string
let cwd: string
const id = randomUUID()
const key = conversationAttentionKey(id)
const file = { title: 'Hello', kind: 'html', path: 'index.html' } as const
const publish = (input: ArtifactInput) => publishArtifact(root, key, cwd, input, 'run')

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'artifact-test-'))
  cwd = join(root, 'project')
  await mkdir(cwd)
  await writeFile(join(cwd, file.path), '<h1>v1</h1>')
})
afterEach(() => rm(root, { recursive: true, force: true }))

it('retains published versions and deletes them with the conversation, leaving originals alone', async () => {
  const first = await publish(file)
  await writeFile(join(cwd, file.path), '<h1>v2</h1>')
  const second = await publish(file)
  expect(second.artifactId).toBe(first.artifactId)
  expect(second.versionId).not.toBe(first.versionId)
  const read = (versionId: string, conversationId = id) => readArtifact(root, cwd, { conversationId, versionId })
  expect((await read(first.versionId)).content).toBe('<h1>v1</h1>')
  expect((await read(second.versionId)).content).toBe('<h1>v2</h1>')
  expect(await listArtifacts(root, id, cwd)).toEqual([second, first])
  await expect(read(second.versionId, randomUUID())).rejects.toThrow()
  await expect(read('../index.html')).rejects.toThrow()
  await deleteConversationHistory(root, { id, cwd })
  expect(await listArtifacts(root, id, cwd)).toEqual([])
  await expect(publish({ ...file, artifactId: first.artifactId })).rejects.toThrow()
  await expect(publish(file)).resolves.toMatchObject(file)
})

it('removes only the deleted session’s editable files even without a snapshot and refuses symlinks', async () => {
  const projects = join(root, 'open-artifacts', 'projects')
  const own = join(projects, id)
  const sibling = join(projects, randomUUID())
  await mkdir(own, { recursive: true })
  await mkdir(sibling)
  await writeFile(join(own, 'document'), 'draft')
  await deleteConversationHistory(root, { id, cwd })
  await symlink(sibling, own)
  await expect(deleteConversationHistory(root, { id, cwd })).rejects.toThrow('拒绝删除')
  await writeFile(join(sibling, 'kept'), 'kept')
})

it('publishes all frames atomically, rejects missing frames and keeps concurrent publications', async () => {
  const frame = { title: 'phone', width: 390, height: 844, path: file.path }
  const design = { title: 'Layout', kind: 'design' as const, frames: [frame, { ...frame, width: 1440 }] }
  await expect(publish({ ...design, frames: [frame, { ...frame, path: 'missing.html' }] })).rejects.toThrow()
  expect(await listArtifacts(root, id, cwd)).toEqual([])
  const [version] = await Promise.all([publish(design), publish(file)])
  expect(await listArtifacts(root, id, cwd)).toHaveLength(2)
  const ref = { conversationId: id, versionId: version.versionId }
  expect((await readArtifact(root, cwd, { ...ref, frame: 1 })).content).toBe('<h1>v1</h1>')
  await expect(readArtifact(root, cwd, { ...ref, frame: 2 })).rejects.toThrow()
})

it('refuses unexpected identity, malformed input, hidden files, escapes and oversized data', async () => {
  for (const path of ['../a.html', '/a.html', '.git/a.html', 'a.md', 'https://example.org/a.html']) {
    expect(() => parseArtifactInput({ ...file, path })).toThrow()
  }
  expect(() => parseArtifactInput({ ...file, sessionKey: key })).toThrow()
  expect(() => parseArtifactInput({ title: 'x', kind: 'design', frames: [{ width: 360, height: Infinity }] })).toThrow()
  await writeFile(join(root, 'outside.html'), 'secret')
  await symlink(join(root, 'outside.html'), join(cwd, 'link.html'))
  await expect(publish({ ...file, path: 'link.html' })).rejects.toThrow()
  await writeFile(join(cwd, '.secret'), 'secret')
  await symlink(join(cwd, '.secret'), join(cwd, 'hidden.html'))
  await expect(publish({ ...file, path: 'hidden.html' })).rejects.toThrow()
  await writeFile(join(cwd, file.path), Buffer.alloc(9 * 1024 * 1024))
  await expect(publish(file)).rejects.toThrow()
  expect(await listArtifacts(root, id, cwd)).toEqual([])
})

it('returns image bytes as a typed data URI and Markdown as text', async () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  await writeFile(join(cwd, 'a.png'), Buffer.from(png, 'base64'))
  await writeFile(join(cwd, 'a.md'), '# Hello')
  for (const [kind, path, expected] of [['image', 'a.png', 'data:image/png;base64,' + png], ['markdown', 'a.md', '# Hello']] as const) {
    const { versionId } = await publish({ title: 'A', kind, path })
    expect((await readArtifact(root, cwd, { conversationId: id, versionId })).content).toBe(expected)
  }
  await writeFile(join(cwd, 'a.png'), '<html>')
  await expect(publish({ title: 'X', kind: 'image', path: 'a.png' })).rejects.toThrow()
})

it('reserves the last session slot for just one concurrent publisher', async () => {
  const dir = join(conversationHistoryRoot(root, { id, cwd }), 'artifacts')
  const first = await publish(file)
  const manifest = JSON.stringify({ input: { ...file, artifactId: first.artifactId }, createdAt: 1, runId: null, size: 1 })
  for (let i = 1; i < 255; ++i) {
    const path = join(dir, randomUUID())
    await mkdir(path)
    await writeFile(join(path, 'version.json'), manifest)
  }
  const attempts = await Promise.allSettled([publish(file), publish(file)])
  expect(attempts.filter(result => result.status === 'fulfilled')).toHaveLength(1)
  expect(await listArtifacts(root, id, cwd)).toHaveLength(256)
})
