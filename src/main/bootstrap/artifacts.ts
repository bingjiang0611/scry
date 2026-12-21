import { app, dialog, type BrowserWindow } from 'electron'
import { basename, join, relative } from 'node:path'
import { artifactKind, editorInput, artifactSize, type ArtifactBounds, type ArtifactRef } from '../../shared/artifacts'
import { conversationAttentionKey } from '../../shared/session-attention'
import { captureArtifact, drainArtifactViews, hideArtifact, moveArtifact, showArtifact } from '../artifact-preview'
import { OpenArtifactsRuntime } from '../open-artifacts-runtime'
import { showEditor } from '../open-artifacts-view'
import { listArtifacts, publishArtifact, readArtifact } from '../artifact-store'
import { readConversationLedger } from '../conversation-ledger-read'
import { authorizedWorkspaceRequest } from '../workspace-authorization'
import type { TrustedRegistrar } from './agent-runtime-ipc'
import { daemonKnownProjectDirectory } from './known-project-daemon'

function viewToken(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128) throw new Error('预览标识无效')
  return value
}

export function registerArtifactHandlers(
  handleTrusted: TrustedRegistrar, userData: string, getWindow: () => BrowserWindow | null, currentCwd: () => string | undefined
): () => Promise<void> {
  const window = () => {
    const win = getWindow()
    if (!win || win.isDestroyed()) throw new Error('窗口已关闭')
    return win
  }
  const recordedCwd = async (id: string) => {
    if (typeof id !== 'string') throw new Error('会话标识无效')
    const conversation = await readConversationLedger(join(userData, 'conversations'), id)
    if (!conversation || conversation.deletion) throw new Error('会话不存在或已删除')
    return conversation.cwd
  }
  const workspace = async (id: string) => {
    const recorded = await recordedCwd(id)
    const cwd = await daemonKnownProjectDirectory(recorded)
    if (cwd !== recorded) throw new Error('会话工作目录已变更')
    return cwd
  }
  const read = async (ref: ArtifactRef) => {
    if (!ref || typeof ref !== 'object') throw new Error('作品引用无效')
    return readArtifact(userData, await recordedCwd(ref.conversationId), ref)
  }
  const html = async (ref: ArtifactRef) => {
    const result = await read(ref)
    if (result.kind !== 'design' && result.kind !== 'html') throw new Error('该作品不支持网页预览')
    return result
  }

  const runtime = new OpenArtifactsRuntime(userData, join(
    app.isPackaged ? join(process.resourcesPath, 'app.asar.unpacked') : app.getAppPath(),
    'node_modules', '@openartifactsai', 'cli'
  ))
  handleTrusted('editor:list', async (_event, id: string) => {
    await recordedCwd(id)
    return runtime.list(id)
  })
  handleTrusted('editor:create', async (_event, id: string, kind: unknown, title: unknown) => {
    const input = editorInput(kind, title)
    await recordedCwd(id)
    return runtime.create(id, input.kind, input.title)
  })
  handleTrusted('editor:show', (_event, id: string, editorId: string, token: string, bounds: ArtifactBounds) => {
    if (typeof id !== 'string' || typeof editorId !== 'string' || !editorId || editorId.length > 160) {
      throw new Error('作品引用无效')
    }
    return showEditor(window(), viewToken(token), bounds, async () => {
      await recordedCwd(id)
      return runtime.open(id, editorId)
    })
  })
  handleTrusted('artifact:list', async (_event, id: string) => listArtifacts(userData, id, await recordedCwd(id)))
  handleTrusted('artifact:add', async (_event, id: string, path?: string) => {
    const cwd = await workspace(id)
    if (path === undefined) {
      const result = await dialog.showOpenDialog(window(), {
        defaultPath: cwd, properties: ['openFile'], title: '添加工作区作品',
        filters: [{ name: '网页、文档和图片', extensions: ['html', 'htm', 'md', 'markdown', 'png', 'jpg', 'jpeg', 'gif', 'webp'] }]
      })
      if (result.canceled || !result.filePaths[0]) return null
      path = relative(cwd, result.filePaths[0])
      await workspace(id)
    }
    if (typeof path !== 'string') throw new Error('文件路径无效')
    authorizedWorkspaceRequest(currentCwd(), { cwd })
    return publishArtifact(userData, conversationAttentionKey(id), cwd, { path, kind: artifactKind(path), title: basename(path) }, null)
  })
  handleTrusted('artifact:read', async (_event, ref: ArtifactRef) => (await read(ref)).content)
  handleTrusted('artifact:capture', async (_event, ref: ArtifactRef, size: unknown) => {
    const { width, height } = artifactSize(size)
    return captureArtifact((await html(ref)).content, width, height)
  })
  handleTrusted('artifact:show', (_event, ref: ArtifactRef, token: string, bounds: ArtifactBounds, size?: unknown) => {
    const viewport = size === undefined ? undefined : artifactSize(size)
    return showArtifact(window(), viewToken(token), async () => {
      const result = await html(ref)
      return { content: result.content, size: result.kind === 'design' ? result.size : viewport }
    }, bounds)
  })
  handleTrusted('artifact:move', (_event, token: string, bounds: ArtifactBounds) => moveArtifact(window(), viewToken(token), bounds))
  handleTrusted('artifact:hide', (_event, token: string, temporary?: boolean) => hideArtifact(window(), viewToken(token), temporary === true))
  return async () => {
    await drainArtifactViews(getWindow())
    await runtime.close().catch(error => console.error('关闭作品编辑器失败', error))
  }
}
