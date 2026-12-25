import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type SyntheticEvent } from 'react'
import ReactMarkdown from 'react-markdown'
import type { Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { canOpenWorkspaceFileExternally } from '@shared/workspace'
import { remarkWorkspaceFileDirectories, resolveWorkspaceFileTargets, type WorkspaceFileTarget } from '../workspace-links'
import { Icon } from './primitives/Icon'
import { Menu, MenuItem } from './primitives/Menu'
import { OverlayPortal } from './OverlayPortal'
import { useMenuDismiss } from './picker-state'
import { useOverlayPosition } from '../hooks/useOverlayPosition'
import { createIncrementalMarkdownPlugin } from '../markdown-incremental'
import { ChineseHeadingText, TypographyText, hasChineseText, isChineseProse, textContentOf } from '../typography'
import { repairStreamingMarkdown } from '../streaming/repair'
import { revealChildren, type RevealSpec } from '../streaming/reveal'

function safeExternalHref(href: string | undefined): string | undefined {
  if (!href) return undefined
  try {
    const protocol = new URL(href).protocol
    return protocol === 'https:' || protocol === 'http:' ? href : undefined
  } catch {
    return href.startsWith('#') ? href : undefined
  }
}

function safeImageSrc(src: string | undefined): string | undefined {
  return src?.startsWith('data:image/') || src?.startsWith('blob:') ? src : undefined
}

// Remember dimensions for remounts without holding onto the encoded images.
const IMAGE_SIZE_CACHE_LIMIT = 128
type ImageSize = { width: number; height: number }
const imageSizeCache = new Map<string, ImageSize>()

function imageSizeKey(src: string): string {
  if (src.length <= 256) return src
  let hash = 2166136261
  for (let index = 0; index < src.length; index++) {
    hash = Math.imul(hash ^ src.charCodeAt(index), 16777619)
  }
  return `${src.length}:${hash >>> 0}`
}

function touchImageSize(key: string, size: ImageSize): void {
  imageSizeCache.delete(key)
  imageSizeCache.set(key, size)
  if (imageSizeCache.size > IMAGE_SIZE_CACHE_LIMIT) {
    const oldest = imageSizeCache.keys().next()
    if (!oldest.done) imageSizeCache.delete(oldest.value)
  }
}

export function cachedImageSize(src: string): ImageSize | undefined {
  const key = imageSizeKey(src)
  const size = imageSizeCache.get(key)
  if (size) touchImageSize(key, size)
  return size
}

export function rememberImageSize(src: string, size: ImageSize): void {
  touchImageSize(imageSizeKey(src), size)
}

function MarkdownImage({ src, alt }: { src: string, alt: string }) {
  const [size, setSize] = useState(() => cachedImageSize(src))
  const remember = (event: SyntheticEvent<HTMLImageElement>): void => {
    const image = event.currentTarget
    if (!image.naturalWidth || !image.naturalHeight) return
    const next = { width: image.naturalWidth, height: image.naturalHeight }
    rememberImageSize(src, next)
    setSize(current => current && current.width === next.width && current.height === next.height ? current : next)
  }
  return <img src={src} alt={alt} width={size?.width} height={size?.height} loading="lazy" decoding="async" onLoad={remember} />
}

function linkedCodeText(node: unknown): string | null {
  const children = (node as { children?: unknown[] } | undefined)?.children
  if (children?.length !== 1) return null
  const code = children[0] as { type?: string; tagName?: string; children?: unknown[] }
  if (code.type !== 'element' || code.tagName !== 'code') return null
  const text = code.children?.[0] as { type?: string; value?: unknown } | undefined
  return code.children?.length === 1 && text?.type === 'text' && typeof text.value === 'string' ? text.value : null
}

function normalizeStrongSpacing(segment: string): string {
  return segment.replace(
    /(^|[^\\*])\*\*([ \t]*)([^*\n]*?\S)([ \t]*)\*\*/g,
    (match, prefix: string, _leading: string, content: string, trailing: string, offset: number, source: string) => {
      const next = source[offset + match.length]
      const contentEnd = content.at(-1) ?? ''
      const needsSeparator = !!trailing || (
        !!next && /[\p{L}\p{N}]/u.test(next) && /[\p{P}\p{S}]/u.test(contentEnd)
      )
      return `${prefix}**${content}**${needsSeparator ? ' ' : ''}`
    }
  )
}

function normalizeOutsideInlineCode(line: string): string {
  let cursor = 0
  let normalized = ''
  while (cursor < line.length) {
    const start = line.indexOf('`', cursor)
    if (start < 0) return normalized + normalizeStrongSpacing(line.slice(cursor))
    let runLength = 1
    while (line[start + runLength] === '`') runLength += 1
    const delimiter = '`'.repeat(runLength)
    const end = line.indexOf(delimiter, start + runLength)
    if (end < 0) return normalized + normalizeStrongSpacing(line.slice(cursor))
    normalized += normalizeStrongSpacing(line.slice(cursor, start))
    normalized += line.slice(start, end + runLength)
    cursor = end + runLength
  }
  return normalized
}

export function normalizeMarkdownForDisplay(source: string): string {
  let fence: { marker: string; length: number } | null = null
  return source.split('\n').map((line) => {
    const match = line.match(/^\s*(`{3,}|~{3,})/)
    if (fence) {
      if (match && match[1][0] === fence.marker && match[1].length >= fence.length) fence = null
      return line
    }
    if (match) {
      fence = { marker: match[1][0], length: match[1].length }
      return line
    }
    return normalizeOutsideInlineCode(line)
  }).join('\n')
}

interface WorkspaceFileLinkContextValue {
  workspaces: readonly string[]
  filePaths: readonly string[]
  onOpen: (target: WorkspaceFileTarget) => void
}

const WorkspaceFileLinkContext = createContext<WorkspaceFileLinkContextValue | null>(null)

const EMPTY_FILE_PATHS: readonly string[] = []

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false
  return true
}

export function reuseWorkspaceFileLinkValue(
  previous: WorkspaceFileLinkContextValue | null,
  roots: readonly string[],
  paths: readonly string[],
  hasOpen: boolean,
  open: (target: WorkspaceFileTarget) => void
): WorkspaceFileLinkContextValue | null {
  if (!hasOpen) return null
  if (previous && sameStrings(previous.workspaces, roots) && sameStrings(previous.filePaths, paths)) return previous
  return { workspaces: roots, filePaths: paths, onOpen: open }
}

export function WorkspaceFileLinkProvider({
  workspaces,
  filePaths,
  onOpen,
  children
}: {
  workspaces: readonly string[]
  filePaths?: readonly string[]
  onOpen?: (target: WorkspaceFileTarget) => void
  children: ReactNode
}) {
  const parent = useContext(WorkspaceFileLinkContext)
  const open = onOpen ?? parent?.onOpen
  const openRef = useRef(open)
  openRef.current = open
  const stableOpen = useCallback((target: WorkspaceFileTarget) => openRef.current?.(target), [])
  const roots = [...new Set([...workspaces, ...(parent?.workspaces ?? [])])]
  const paths = filePaths ?? EMPTY_FILE_PATHS
  const previous = useRef<WorkspaceFileLinkContextValue | null>(null)
  const value = reuseWorkspaceFileLinkValue(previous.current, roots, paths, Boolean(open), stableOpen)
  previous.current = value
  return <WorkspaceFileLinkContext.Provider value={value}>{children}</WorkspaceFileLinkContext.Provider>
}

function WorkspaceFileChoices({ targets, reference, onOpen, children }: {
  targets: WorkspaceFileTarget[]
  reference: string
  onOpen: (target: WorkspaceFileTarget) => void
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLSpanElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement | null>(null)
  const position = useOverlayPosition({ open, anchor: trigger.current, capHeight: true })
  useMenuDismiss({ open, close: () => setOpen(false), rootRef: root, triggerRef: trigger, menuRef: menu })
  const label = `${reference} · 打开匹配的文件`
    return <span className="md-file-choices" ref={root}>
      <button type="button" className="md-file-ref" title={label} aria-label={label}
        ref={trigger} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        {children}<Icon name="chevronDown" />
      </button>
      {open && <OverlayPortal>
        <Menu ref={(node) => { menu.current = node; position.setFloating(node) }} className="md-file-choice-menu"
          style={{ ...position.floatingStyles, transformOrigin: 'top left' }} label={label} onBlur={event => {
            if (!root.current?.contains(event.relatedTarget) && !menu.current?.contains(event.relatedTarget as Node | null)) setOpen(false)
          }}>
          {targets.map((target, index) => (
            <MenuItem key={index} onClick={() => { setOpen(false); trigger.current?.focus(); onOpen(target) }}>
              {target.path.startsWith('/') ? target.path : `${target.cwd}/${target.path}`}
            </MenuItem>
          ))}
        </Menu>
      </OverlayPortal>}
    </span>
}

function WorkspaceFileAction({ targets, reference, title, onOpen, children }: {
  targets: WorkspaceFileTarget[]
  reference: string
  title: string
  onOpen: (target: WorkspaceFileTarget) => void
  children: ReactNode
}) {
  if (targets.length > 1) return <WorkspaceFileChoices targets={targets} reference={reference} onOpen={onOpen}>{children}</WorkspaceFileChoices>

  return <button type="button" className="md-file-ref" title={title} aria-label={title} onClick={(event) => {
    const selection = window.getSelection()
    // Chromium also clicks a button after dragging its selectable text. Keep the selection
    // instead of opening a preview; keyboard activation must still work with a selection.
    if (event.detail > 0 && selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return
    onOpen(targets[0])
  }}>
    <Icon name="file" className="md-file-ref-icon" />{children}
  </button>
}

type RevealText = (children: ReactNode, node: { position?: { start?: { offset?: number }; end?: { offset?: number } } } | undefined) => ReactNode

const identityReveal: RevealText = (children) => children

function createBaseComponents(revealProse: RevealText = identityReveal, revealCode: RevealText = revealProse): Components {
  return {
  h1: ({ node, children, className, ...props }) => {
    const chinese = hasChineseText(children)
    const text = revealProse(children, node)
    return <h1 {...props} lang={chinese ? 'zh-CN' : undefined} className={[className, chinese ? 'zh-balanced-heading' : ''].filter(Boolean).join(' ') || undefined}>
      {chinese ? <ChineseHeadingText>{text}</ChineseHeadingText> : <TypographyText>{text}</TypographyText>}
    </h1>
  },
  h2: ({ node, children, className, ...props }) => {
    const chinese = hasChineseText(children)
    const text = revealProse(children, node)
    return <h2 {...props} lang={chinese ? 'zh-CN' : undefined} className={[className, chinese ? 'zh-balanced-heading' : ''].filter(Boolean).join(' ') || undefined}>
      {chinese ? <ChineseHeadingText>{text}</ChineseHeadingText> : <TypographyText>{text}</TypographyText>}
    </h2>
  },
  h3: ({ node, children, className, ...props }) => {
    const chinese = hasChineseText(children)
    const text = revealProse(children, node)
    return <h3 {...props} lang={chinese ? 'zh-CN' : undefined} className={[className, chinese ? 'zh-balanced-heading' : ''].filter(Boolean).join(' ') || undefined}>
      {chinese ? <ChineseHeadingText>{text}</ChineseHeadingText> : <TypographyText>{text}</TypographyText>}
    </h3>
  },
  p: ({ node, children, className, ...props }) => {
    const chinese = hasChineseText(children)
    const prose = chinese && isChineseProse(children)
    return <p {...props} lang={chinese ? 'zh-CN' : undefined} className={[className, prose ? 'zh-prose' : ''].filter(Boolean).join(' ') || undefined}>
      <TypographyText>{revealProse(children, node)}</TypographyText>
    </p>
  },
  li: ({ node, children, ...props }) => {
    const chinese = hasChineseText(children)
    return <li {...props} lang={chinese ? 'zh-CN' : undefined}><TypographyText>{revealProse(children, node)}</TypographyText></li>
  },
  img: ({ src, alt }) => {
    // 只放行内联 data:/blob: 图片（远程图片仍然阻断）；懒加载 + 异步解码避免长会话里
    // 一次性解码所有历史图片阻塞主线程。
    const safe = safeImageSrc(typeof src === 'string' ? src : undefined)
    return safe
      ? <MarkdownImage src={safe} alt={alt ?? ''} />
      : <span role="img" aria-label={alt ? `已阻止远程图片：${alt}` : '已阻止远程图片'}>[远程图片已阻止]</span>
  },
  table: ({ node: _node, children, ...props }) => (
    <div className="md-table-scroll" role="region" aria-label="表格，可横向和纵向滚动" tabIndex={0}>
      <table {...props}>{children}</table>
    </div>
  ),
  // 表格单元是数据：按字母揭示，和代码块同一套。
  td: ({ node, children, ...props }) => <td {...props}>{revealCode(children, node)}</td>,
  th: ({ node, children, ...props }) => <th {...props}>{revealCode(children, node)}</th>
  }
}


const remarkPlugins = [remarkGfm, remarkWorkspaceFileDirectories]
export const STREAMING_MARKDOWN_LIGHTWEIGHT_THRESHOLD = 48_000
const PROGRESSIVE_MARKDOWN_CHUNK_TARGET = 8_000

export function streamingMarkdownInterval(sourceLength: number): number {
  // 人眼无法从逐帧 Markdown 重排中获益；把短回复限制在约 12fps，长回复继续降频，
  // 为输入、滚动和停止按钮保留 renderer 主线程时间。
  if (sourceLength <= 12_000) return 80
  if (sourceLength <= STREAMING_MARKDOWN_LIGHTWEIGHT_THRESHOLD) return 120
  return 200
}

export function shouldUseLightweightStreamingMarkdown(sourceLength: number, streaming: boolean): boolean {
  return streaming && sourceLength > STREAMING_MARKDOWN_LIGHTWEIGHT_THRESHOLD
}

/**
 * Split only at ATX headings outside fenced code. References, footnotes and HTML block contexts
 * keep a single authoritative parse; a leading '<' conservatively disables splitting.
 */
export function splitMarkdownForProgressiveRender(source: string): string[] {
  if (source.length <= STREAMING_MARKDOWN_LIGHTWEIGHT_THRESHOLD) return [source]
  if (/^[\t ]*\[[^\]]+\]:[\t ]*/m.test(source) || /\[\^[^\]]+\]/.test(source) || /^[\t ]*</m.test(source)) return [source]
  const lines = source.split('\n')
  const sections: string[] = []
  let current: string[] = []
  let fence: { marker: string; length: number } | null = null
  const flush = (): void => {
    if (current.length === 0) return
    sections.push(current.join('\n'))
    current = []
  }
  for (const line of lines) {
    const fenceLine = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    const marker = fenceLine?.[1]
    if (fence) {
      current.push(line)
      if (marker && marker[0] === fence.marker && marker.length >= fence.length && !fenceLine![2].trim()) fence = null
      continue
    }
    if (marker && (marker[0] === '~' || !fenceLine![2].includes('`'))) {
      fence = { marker: marker[0], length: marker.length }
      current.push(line)
      continue
    }
    if (/^#{1,4}\s+\S/.test(line) && current.length > 0) flush()
    current.push(line)
  }
  flush()
  if (sections.length < 2) return [source]
  const chunks: string[] = []
  let pending = ''
  for (const section of sections) {
    const joined = pending ? `${pending}\n${section}` : section
    if (pending && joined.length > PROGRESSIVE_MARKDOWN_CHUNK_TARGET) {
      chunks.push(pending)
      pending = section
    } else pending = joined
  }
  if (pending) chunks.push(pending)
  return chunks.length > 1 ? chunks : [source]
}

function useSampledMarkdownSource(source: string, streaming: boolean): string {
  const latest = useRef(source)
  latest.current = source
  const timer = useRef<number | null>(null)
  const sampledAt = useRef(0)
  const [sampled, setSampled] = useState(source)
  useEffect(() => {
    if (!streaming || !source.startsWith(sampled)) {
      if (timer.current != null) window.clearTimeout(timer.current)
      timer.current = null
      sampledAt.current = performance.now()
      setSampled(source)
      return
    }
    if (sampled === source) return
    const interval = streamingMarkdownInterval(source.length)
    const remaining = interval - (performance.now() - sampledAt.current)
    if (remaining <= 0) {
      sampledAt.current = performance.now()
      setSampled(source)
    } else if (timer.current == null) {
      timer.current = window.setTimeout(() => {
        timer.current = null
        sampledAt.current = performance.now()
        setSampled(latest.current)
      }, remaining)
    }
  }, [sampled, source, streaming])
  useEffect(() => () => {
    if (timer.current != null) window.clearTimeout(timer.current)
  }, [])
  return !streaming || !source.startsWith(sampled) ? source : sampled
}

const MarkdownChunk = memo(function MarkdownChunk({
  source,
  components,
  streaming = false
}: {
  source: string
  components: Components
  streaming?: boolean
  // Memo trigger only; link components read the latest context from a ref.
  linkVersion: WorkspaceFileLinkContextValue | null
}) {
  const incremental = streaming && /(?:^|\n) {0,3}(?:`{3}|~{3})/.test(source)
  const plugins = useMemo(() => incremental
    ? [...remarkPlugins, createIncrementalMarkdownPlugin()]
    : remarkPlugins, [incremental])
  return (
    <ReactMarkdown
      remarkPlugins={plugins}
      components={components}
      urlTransform={(url, key) => key === 'src' ? (safeImageSrc(url) ?? '') : url}
    >
      {source}
    </ReactMarkdown>
  )
})

function useProgressiveChunkCount(chunks: readonly string[]): number {
  const [count, setCount] = useState(1)
  useEffect(() => {
    setCount(1)
    if (chunks.length <= 1) return
    let frame = 0
    const advance = (): void => {
      setCount((current) => {
        if (current >= chunks.length) return current
        frame = window.requestAnimationFrame(advance)
        return current + 1
      })
    }
    frame = window.requestAnimationFrame(advance)
    return () => window.cancelAnimationFrame(frame)
  }, [chunks])
  return Math.min(count, chunks.length)
}

const MarkdownImpl = memo(function MarkdownImpl({ children, streaming = false, reveal }: {
  children: string
  streaming?: boolean
  reveal?: RevealSpec
}) {
  // 流式期只补全到“能渲染”为止；settled 文本仍用原文，外观不变。
  const source = useMemo(() => streaming ? repairStreamingMarkdown(children) : children, [children, streaming])
  const sampledChildren = useSampledMarkdownSource(source, streaming)
  const lightweight = shouldUseLightweightStreamingMarkdown(sampledChildren.length, streaming)
  const normalizedChildren = lightweight ? sampledChildren : normalizeMarkdownForDisplay(sampledChildren)
  const progressiveChunks = useMemo(
    () => !streaming ? splitMarkdownForProgressiveRender(normalizedChildren) : [normalizedChildren],
    [normalizedChildren, streaming]
  )
  const [formatWholeDocument, setFormatWholeDocument] = useState(false)
  useEffect(() => setFormatWholeDocument(false), [normalizedChildren])
  const deferredWholeDocument = !streaming && normalizedChildren.length > STREAMING_MARKDOWN_LIGHTWEIGHT_THRESHOLD && progressiveChunks.length === 1
  const progressiveCount = useProgressiveChunkCount(progressiveChunks)
  const workspaceFileLink = useContext(WorkspaceFileLinkContext)
  const workspaceFileLinkRef = useRef(workspaceFileLink)
  workspaceFileLinkRef.current = workspaceFileLink
  const revealKey = reveal ? `${reveal.kind}:${reveal.effect}:${reveal.animateFrom}` : ''
  // react-markdown 把这里返回的函数直接当元素类型；每次流式采样重建它们会让 React
  // 整棵子树卸载重挂，所有 stream-word 的淡入从头重播，画面就会一直闪。
  // 函数身份只随 revealKey 变，最新参数分别从 ref 读。
  const revealRef = useRef(reveal)
  revealRef.current = reveal
  const tailFromRef = useRef(0)
  tailFromRef.current = normalizedChildren.trimEnd().length
  const revealText = useMemo(() => {
    if (!revealKey) return { prose: identityReveal, code: identityReveal }
    const prose = (kids: ReactNode, node: Parameters<RevealText>[1]): ReactNode => {
      const spec = revealRef.current
      return spec ? revealChildren(kids, spec, Number.POSITIVE_INFINITY, node?.position?.start?.offset ?? 0) : kids
    }
    const code = (kids: ReactNode, node: Parameters<RevealText>[1]): ReactNode => {
      const spec = revealRef.current
      if (!spec) return kids
      // 节点 offset 属于 ReactMarkdown 实际解析的字符串，尾部判断用同一份文本量。
      const tailFrom = tailFromRef.current
      // 非尾部单元格不参与解码；否则每个短单元格都会把自己的末 7 个字换成替身。
      if ((node?.position?.end?.offset ?? -1) < tailFrom - 1) return kids
      return revealChildren(kids,
        { kind: 'letter', effect: 'decode', animateFrom: spec.animateFrom },
        textContentOf(kids).length,
        node?.position?.start?.offset ?? 0)
    }
    return { prose, code }
  }, [revealKey])
  const components = useMemo<Components>(() => ({
    ...createBaseComponents(revealText.prose, revealText.code),
    a: ({ node, href, children: linkChildren, ...props }) => {
      const workspaceFileLink = workspaceFileLinkRef.current
      const safe = safeExternalHref(href)
      const codeText = linkedCodeText(node)
      const content = codeText == null ? linkChildren : <code>{codeText}</code>
      if (safe) {
        const external = /^https?:/.test(safe)
        return <a {...props} href={safe} {...(external ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>{content}</a>
      }
      const targets = workspaceFileLink && href
        ? resolveWorkspaceFileTargets(workspaceFileLink.workspaces, `@${node?.properties['data-scry-file-reference'] ?? href}`, workspaceFileLink.filePaths)
        : []
      if (!targets.length || !workspaceFileLink) return <span>{content}</span>
      return <WorkspaceFileAction targets={targets} reference={href ?? ''} title={`${targets[0].path} · 打开文件`} onOpen={workspaceFileLink.onOpen}>
        {content}
      </WorkspaceFileAction>
    },
    code: ({ node, children: codeChildren, className, ...props }) => {
      const workspaceFileLink = workspaceFileLinkRef.current
      const rendered = revealText.code(codeChildren, node)
      const reference = String(codeChildren)
      // Markdown adds one terminal newline to block code. Do not copy that synthetic
      // character as a trailing separator; preserve whitespace from the source itself.
      if (reference.endsWith('\n')) {
        return <code {...props} className={className}>{revealText.code(reference.slice(0, -1), node)}</code>
      }
      const externalHref = safeExternalHref(reference)
      if (externalHref && /^https?:\/\//i.test(externalHref)) {
        return (
          <a href={externalHref} target="_blank" rel="noopener noreferrer">
            <code {...props} className={className}>{rendered}</code>
          </a>
        )
      }
      const targets = workspaceFileLink && !reference.includes('\n')
        ? resolveWorkspaceFileTargets(workspaceFileLink.workspaces,
          typeof node?.properties['data-scry-file-reference'] === 'string'
            ? `@${node.properties['data-scry-file-reference']}` : reference, workspaceFileLink.filePaths)
        : []
      if (!targets.length || !workspaceFileLink) return <code {...props} className={className}>{rendered}</code>

      const target = targets[0]
      const external = reference.endsWith('/') || canOpenWorkspaceFileExternally(target.path)
      const title = external ? `${target.path} · 在外部应用打开` : `${target.path} · 在右侧文件面板打开`
      return (
        <WorkspaceFileAction targets={targets} reference={reference} title={title} onOpen={workspaceFileLink.onOpen}>
          <code {...props} className={className}>{rendered}</code>
        </WorkspaceFileAction>
      )
    }
  }), [revealText])
  if (lightweight) {
    // Parsing an ever-growing large GFM document can monopolize the renderer for hundreds of
    // milliseconds per sample. Preserve every character in a cheap, selectable live view.
    return <pre className="md-streaming-plain" aria-label="大型回复流式文本">{sampledChildren}</pre>
  }
  if (progressiveChunks.length > 1) {
    const remaining = progressiveChunks.slice(progressiveCount).join('\n')
    return (
      <>
        {progressiveChunks.slice(0, progressiveCount).map((source, index) => (
          <MarkdownChunk key={`${index}:${source.length}`} source={source} components={components} linkVersion={workspaceFileLink} />
        ))}
        {remaining ? <pre className="md-streaming-plain" aria-label="等待格式化的完整文本">{remaining}</pre> : null}
      </>
    )
  }
  if (deferredWholeDocument && !formatWholeDocument) {
    return (
      <>
        <button type="button" className="md-format-whole" onClick={() => setFormatWholeDocument(true)}>格式化全文</button>
        <pre className="md-streaming-plain" aria-label="大型回复完整文本">{normalizedChildren}</pre>
      </>
    )
  }
  return <MarkdownChunk source={normalizedChildren} components={components} streaming={streaming} linkVersion={workspaceFileLink} />
})

export default MarkdownImpl
