import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OpenArtifactsRuntime } from './open-artifacts-runtime'

const runtimeDir = resolve('node_modules/@openartifactsai/cli')
let userData: string
let runtime: OpenArtifactsRuntime
const session = randomUUID()

beforeEach(async () => {
  userData = await realpath(await mkdtemp(join(tmpdir(), 'scry-editor-')))
  runtime = new OpenArtifactsRuntime(userData, runtimeDir)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await runtime.close()
  await rm(userData, { force: true, recursive: true })
})

it('lists only this conversation without starting a daemon, then opens the three local editors after restart', async () => {
  const state = join(userData, 'open-artifacts', 'state', 'daemon.json')
  vi.stubEnv('OPEN_ARTIFACTS_HOME', join(userData, 'external-home'))
  vi.stubEnv('OPEN_ARTIFACTS_DAEMON_BIN', join(userData, 'external-daemon'))
  expect(await runtime.list(session)).toEqual([])
  expect(await readdir(userData)).toEqual([])
  const items = []
  for (const kind of ['design', 'docs', 'slides'] as const) {
    items.push(await runtime.create(session, kind, '作品 ' + kind))
  }
  await runtime.close()
  expect(await readdir(userData)).toEqual(['open-artifacts'])
  expect(await runtime.list(session)).toEqual([...items].reverse())
  await expect(runtime.open(randomUUID(), items[0].id)).rejects.toThrow('当前会话')
  await expect(access(state)).rejects.toMatchObject({ code: 'ENOENT' })
  for (const item of items) {
    const { url, origins } = await runtime.open(session, item.id)
    const shell = new URL(url)
    expect(shell.pathname).toBe('/a/' + item.id)
    expect(shell.searchParams.get('oa_view')).toBeTruthy()
    expect(origins).toEqual([shell.origin, `http://${item.kind}.type.localhost:${shell.port}`])
  }
}, 30_000)

it('rejects workspace escapes and a project marker that points at a different conversation', async () => {
  const base = join(userData, 'open-artifacts')
  const registry = join(base, 'state', 'artifacts')
  const workspace = join(base, 'projects', session)
  const folder = join(workspace, randomUUID())
  const id = 'art_1234567890'
  await mkdir(registry, { recursive: true })
  await mkdir(join(folder, 'doc'), { recursive: true })
  await writeFile(join(folder, 'doc/doc.json'), '{}')
  await writeFile(join(folder, '.artifact.json'), JSON.stringify({ id, type: 'docs' }))
  const title = '新'.repeat(200)
  const register = (creator: string) => writeFile(join(registry, id + '.json'), JSON.stringify({
    id, type: 'docs', root: folder, typeSource: 'builtin', title,
    owner: { harness: 'scry', session, workspace }, createdBy: { harness: 'scry', session: creator }
  }))
  await register(session)
  expect(await runtime.list(session)).toEqual([{ id, kind: 'docs', title }])
  await register(randomUUID())
  await expect(runtime.open(session, id)).rejects.toThrow('当前会话')
  const sibling = randomUUID()
  await symlink(join(base, 'projects', session), join(base, 'projects', sibling))
  await expect(runtime.list(sibling)).rejects.toThrow('目录无效')
  await expect(runtime.list('../')).rejects.toThrow('会话标识')
})
