export type EditorKind = 'design' | 'docs' | 'slides'

export interface EditorArtifact {
  id: string
  kind: EditorKind
  title: string
}

export function isEditorKind(kind: unknown): kind is EditorKind {
  return kind === 'design' || kind === 'docs' || kind === 'slides'
}

export function editorInput(kind: unknown, name: unknown): Pick<EditorArtifact, 'kind' | 'title'> {
  if (!isEditorKind(kind)) throw new Error('不支持的作品类型')
  return { kind, title: title(name) }
}

export interface ArtifactSize {
  width: number
  height: number
}

export interface ArtifactBounds extends ArtifactSize {
  x: number
  y: number
}

export interface ArtifactCapture {
  src: string
  hits: Array<{ x: number; y: number; selector: string }>
}

export interface ArtifactFrame extends ArtifactSize {
  title: string
  path: string
}

export type ArtifactInput = { title: string; artifactId?: string } & (
  | { kind: 'html' | 'markdown' | 'image'; path: string }
  | { kind: 'design'; frames: ArtifactFrame[] }
)

export type ArtifactVersion = ArtifactInput & {
  artifactId: string
  versionId: string
  createdAt: number
  runId: string | null
}

export interface ArtifactRef {
  conversationId: string
  versionId: string
  frame?: number
}

export function tryArtifactKind(path: string): 'html' | 'markdown' | 'image' | undefined {
  if (/\.html?$/i.test(path)) return 'html'
  if (/\.(?:md|markdown)$/i.test(path)) return 'markdown'
  if (/\.(?:png|jpe?g|webp|gif)$/i.test(path)) return 'image'
  return undefined
}

export function artifactKind(path: string): 'html' | 'markdown' | 'image' {
  const kind = tryArtifactKind(path)
  if (!kind) throw new Error('仅支持 HTML、Markdown、PNG、JPEG、WebP 和 GIF 文件')
  return kind
}

export function artifactSize(value: unknown): ArtifactSize {
  if (!value || typeof value !== 'object') throw new Error('缺少画板尺寸')
  const { width, height } = value as Partial<ArtifactSize>
  if (typeof width !== 'number' || !Number.isInteger(width) || width < 160 || width > 2560 ||
    typeof height !== 'number' || !Number.isInteger(height) || height < 120 || height > 2560) {
    throw new Error('画板宽度需为 160–2560，高度需为 120–2560')
  }
  return { width, height }
}

function title(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[\0-\x1f]/.test(value)) {
    throw new Error('标题不能为空或超过 160 个字符')
  }
  return value.trim()
}

function file(value: unknown, kind: string): string {
  if (typeof value !== 'string' || value.length > 1024 || value.trim() !== value ||
    /[\\:\0-\x1f]/.test(value) || value.split('/').some(part => !part || part.startsWith('.'))) {
    throw new Error('请使用工作区内的相对路径，不支持隐藏文件或隐藏目录')
  }
  if (artifactKind(value) !== kind) throw new Error('文件格式和作品类型不匹配')
  return value
}

export function parseArtifactInput(value: unknown): ArtifactInput {
  if (!value || typeof value !== 'object') throw new Error('作品参数无效')
  const input = value as Record<string, unknown>
  const artifactId = input.artifactId
  if (artifactId !== undefined && (typeof artifactId !== 'string' || !/^[a-f0-9]{64}$/.test(artifactId))) {
    throw new Error('作品 ID 无效')
  }
  const base = { title: title(input.title), ...(artifactId ? { artifactId } : {}) }
  const { kind, frames } = input
  const allowed = ['kind', 'title', 'artifactId', kind === 'design' ? 'frames' : 'path']
  if (Object.keys(input).some(key => !allowed.includes(key))) throw new Error('作品包含未知字段')
  if (kind === 'design') {
    if (!Array.isArray(frames) || !frames.length || frames.length > 8) throw new Error('设计稿需要 1 至 8 个画板')
    return { ...base, kind, frames: frames.map((frame: unknown) => {
      const size = artifactSize(frame)
      const item = frame as Record<string, unknown>
      if (Object.keys(item).some(key => !['title', 'path', 'width', 'height'].includes(key))) throw new Error('画板包含未知字段')
      return { title: title(item.title), path: file(item.path, 'html'), ...size }
    }) }
  }
  if (kind !== 'html' && kind !== 'markdown' && kind !== 'image') throw new Error('作品类型无效')
  return { ...base, kind, path: file(input.path, kind) }
}
