import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { api, createHarness, RUNTIME_ENTRY, type Harness } from '@openartifactsai/harness-kit'
import { isEditorKind, type EditorArtifact, type EditorKind } from '../shared/artifacts'
import { conversationIdPattern } from './conversation-schema'

const artifactId = /^art_[0-9a-z]{10,40}$/
const artifactPrefix = 'open-artifacts://artifact/'
const contentFile = { design: 'canvas.json', docs: 'doc.json', slides: 'deck.json' }

function missing(error: NodeJS.ErrnoException) {
  if (error.code === 'ENOENT') return null
  throw error
}

async function directory(parent: string, name: string, create = false) {
  const path = join(parent, name)
  if (create) {
    try { await mkdir(path, { mode: 0o700 }) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  }
  if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) throw new Error('作品目录无效')
  return path
}

function starter(kind: EditorKind, title: string, url: string) {
  if (kind === 'docs') {
    const markdown = '# ' + title.replace(/[\\`*_{}[\]()<>!~|]/g, '\\$&') + '\n'
    return { action: 'call', url, name: 'create', args: { call: { name: title, doc: { markdown } } } }
  }
  const createdOnFiles = { v: 1, at: new Date().toISOString() }
  const text = title.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('{', '&#123;')
  if (kind === 'design') {
    const canvas = {
      v: 3, createdOnFiles, title, launch: { view: 'canvas' }, pages: [],
      boards: { 'Main.dc.html': { x: 0, y: 0, w: 880, h: 560 } }, order: ['Main.dc.html'], notes: {}, designSystems: []
    }
    return { action: 'publish', url, files: {
      'project/canvas.json': JSON.stringify(canvas),
      'project/Main.dc.html': `<!doctype html>
<html><head><meta charset="utf-8"><title>${text}</title><script src="./support.js"></script></head>
<body><x-dc>
<div style="display:flex;width:880px;height:560px;align-items:center;justify-content:center;background:#fff;color:#1c2535">
<h1 style="margin:0;font-size:56px">${text}</h1>
</div></x-dc>
<script type="text/x-dc" data-dc-script data-props='{"$preview":{"width":880,"height":560}}'>
class Component extends DCLogic { renderVals() { return {} } }
</script></body></html>`
    } }
  }
  const deck = {
    v: 5, createdOnFiles, lists: 'css', format: { v: 1, shared: ['project/deck.css'] },
    title, order: ['cover'], cover: 'cover', designSystems: []
  }
  return { action: 'publish', url, files: {
    'project/deck.json': JSON.stringify(deck),
    'project/deck.css': 'section {background:#fff;color:#1c2535} h1 {position:absolute;left:160px;top:400px;width:1600px;font-size:96px;text-align:center}',
    'project/slides/cover.html': `<section id="cover"><h1>${text}</h1></section>`
  } }
}

export class OpenArtifactsRuntime {
  private connection?: Promise<Harness>

  constructor(private readonly userData: string, private readonly runtimeDir: string) {}

  private async paths(session: string, create: boolean) {
    if (!conversationIdPattern.test(session)) throw new Error('会话标识无效')
    const base = await directory(await realpath(this.userData), 'open-artifacts', create)
    const home = await directory(base, 'state', create)
    const projects = await directory(base, 'projects', create)
    const workspace = await directory(projects, session, create)
    return { home, workspace }
  }

  private async connect(home: string, workspace: string, session: string) {
    this.connection ??= createHarness({
      harness: 'scry', home, embed: { origins: [], mode: 'view', remote: 'deny' }, open: () => false,
      daemon: {
        bin: join(this.runtimeDir, RUNTIME_ENTRY),
        env: { HOME: home, PATH: '/usr/bin:/bin', OPEN_ARTIFACTS_RUNTIME_UPDATE: 'off' }
      }
    }).catch(error => {
      this.connection = undefined
      throw error
    })
    const harness = await this.connection
    await harness.attach({ session, workspace })
    return harness
  }

  async list(session: string): Promise<EditorArtifact[]> {
    const paths = await this.paths(session, false).catch(missing)
    if (!paths) return []
    const { home, workspace } = paths
    const registry = await directory(home, 'artifacts').catch(missing)
    if (!registry) return []
    const items: EditorArtifact[] = []
    for (const entry of await readdir(workspace, { withFileTypes: true })) {
      if (!entry.isDirectory() || !conversationIdPattern.test(entry.name)) continue
      const folder = await directory(workspace, entry.name)
      const marker = join(folder, '.artifact.json')
      const status = await lstat(marker).catch(missing)
      if (!status?.isFile()) continue
      const { id, type } = JSON.parse(await readFile(marker, 'utf8'))
      if (typeof id !== 'string' || !artifactId.test(id) || !isEditorKind(type)) continue
      const path = join(registry, id + '.json')
      if (!(await lstat(path).catch(missing))?.isFile()) continue
      const record = JSON.parse(await readFile(path, 'utf8'))
      if (record.id !== id || record.root !== folder || record.type !== type || record.typeSource !== 'builtin' ||
        record.createdBy?.harness !== 'scry' || record.createdBy.session !== session ||
        record.owner?.harness !== 'scry' || record.owner.session !== session || record.owner.workspace !== workspace) continue
      // Open Artifacts allows longer titles on rename than Scry accepts for new works.
      const title: unknown = record.title
      if (typeof title !== 'string' || !title.trim() || title.length > 200) continue
      // The SDK allocates the project before its first write. Don't expose partially created projects.
      const content = await directory(folder, type === 'docs' ? 'doc' : 'project').catch(missing)
      if (content && (await lstat(join(content, contentFile[type])).catch(missing))?.isFile()) items.push({ id, kind: type, title })
    }
    return items.sort((a, b) => b.id.localeCompare(a.id))
  }

  async create(session: string, kind: EditorKind, title: string): Promise<EditorArtifact> {
    const { home, workspace } = await this.paths(session, true)
    const harness = await this.connect(home, workspace, session)
    const caller = { session, workspace }
    const folder = join(workspace, randomUUID())
    const result = await harness.call('Artifact', {
      action: 'publish', type_url: 'open-artifacts://type/' + kind, title, folder, open: 'never'
    }, caller)
    if (result.error) throw new Error(result.error.message)
    const { url } = result
    const id = typeof url === 'string' ? url.slice(artifactPrefix.length) : ''
    if (!artifactId.test(id) || url !== artifactPrefix + id || result.root !== folder) {
      throw new Error('编辑器返回的作品引用无效')
    }
    const initial = await harness.call('Artifact', starter(kind, title, url), caller)
    if (initial.error) throw new Error(initial.error.message)
    return { id, kind, title }
  }

  async open(session: string, id: string) {
    const item = (await this.list(session)).find(record => record.id === id)
    if (!item) throw new Error('当前会话中没有此作品')
    const { home, workspace } = await this.paths(session, false)
    const harness = await this.connect(home, workspace, session)
    const view = await harness.view(artifactPrefix + id)
    const state = harness.client.state
    if (!state || view.remote || !view.view) throw new Error('无法打开本地作品')
    const boot = await api<{ page?: string; problem?: string }>(state, 'artifacts.boot', undefined, {
      query: { id }, signal: AbortSignal.timeout(20_000)
    })
    if (!boot.page) throw new Error(boot.problem || '作品编辑器未能启动')
    const shell = new URL(view.embedUrl)
    const page = new URL(boot.page)
    if (shell.protocol !== 'http:' || shell.hostname !== '127.0.0.1' || !shell.port || shell.pathname !== '/a/' + id ||
      shell.username || shell.password || shell.origin !== new URL(state.url).origin || shell.searchParams.get('oa_view') !== view.view ||
      page.username || page.password || page.origin !== `http://${item.kind}.type.localhost:${shell.port}`) {
      throw new Error('作品编辑器来源无效')
    }
    shell.searchParams.set('toolbar', '0')
    return { url: shell.href, origins: [shell.origin, page.origin] }
  }

  async close(): Promise<void> {
    if (!this.connection) return
    const harness = await this.connection
    try { await harness.daemon.stop() }
    finally {
      harness.close()
      this.connection = undefined
    }
  }
}

export interface EditorPage {
  url: string
  origins: string[]
}

export function editorRequests(page: EditorPage) {
  const entry = new URL(page.url)
  if (entry.protocol !== 'http:' || entry.hostname !== '127.0.0.1' || !entry.port ||
    entry.username || entry.password || !/^\/a\/art_[a-zA-Z0-9_-]+$/.test(entry.pathname) ||
    !page.origins.includes(entry.origin)) throw new Error('本机编辑器地址无效')
  const origins = new Set(page.origins.filter(origin =>
    origin === entry.origin || ['design', 'slides', 'docs'].some(kind => origin === 'http://' + kind + '.type.localhost:' + entry.port)))
  return (url: string, mainFrame: boolean) => {
    if (mainFrame) return url === page.url
    if (url.startsWith('data:') || url.startsWith('blob:') || url === 'about:blank' || url === 'about:srcdoc') return true
    const target = URL.parse(url)
    return !!target && !target.username && !target.password &&
      origins.has(target.origin.replace(/^ws:/, 'http:'))
  }
}
