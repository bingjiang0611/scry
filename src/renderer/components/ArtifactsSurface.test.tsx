import { describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ArtifactVersion, EditorArtifact } from '@shared/artifacts'
import { artifactSelection, ArtifactsSurface } from './ArtifactsSurface'
import { artifactScale, selectionBounds } from './ArtifactBoard'
import { ArtifactDocument } from './ArtifactReader'
import { ViewChrome } from './ViewChrome'

const boards = [
  { title: '桌面首页', path: 'index.html', width: 1440, height: 900 },
  { title: '手机首页', path: 'index.html', width: 390, height: 844 }
]
const design: ArtifactVersion = {
  title: '改版', kind: 'design', artifactId: 'design', versionId: 'new', createdAt: 3, frames: boards, runId: 'run'
}
const old: ArtifactVersion = { ...design, versionId: 'old', createdAt: 1 }
const notes: ArtifactVersion = {
  title: '说明', kind: 'markdown', artifactId: 'notes', versionId: 'notes', path: 'notes.md', createdAt: 2, runId: null
}
const items = [design, notes, old]

function render(versions: ArtifactVersion[], error?: string, editors: EditorArtifact[] = []) {
  return renderToStaticMarkup(<ArtifactsSurface conversationId="conversation" onReference={vi.fn()} catalog={{
    versions, editors, count: versions.length + editors.length, adding: false, added: undefined, add: vi.fn(), refresh: vi.fn(), error
  }} />)
}

describe('Artifacts 会话作品', () => {
  it('按作品展示最新快照，保留指定历史版本和正在阅读的其他作品', () => {
    expect(artifactSelection(items)).toEqual({ items: [design, notes], history: [design, old], version: design })
    expect(artifactSelection(items, { artifactId: 'notes' }).version).toBe(notes)
    expect(artifactSelection(items, { artifactId: 'design' }).version).toBe(design)
    expect(artifactSelection(items, { artifactId: 'design', versionId: 'old' }).version).toBe(old)
    expect(artifactSelection(items, { artifactId: 'notes', versionId: 'old' }).version).toBe(notes)
    expect(artifactSelection([], { artifactId: 'design' }).version).toBeUndefined()
  })

  it('在会话标题区提供作品入口，在侧栏并排展示多种尺寸和历史版本', () => {
    const chrome = renderToStaticMarkup(<ViewChrome cwd="/repo" showPanel showSummary={false}
      artifacts={{ count: 2, open: vi.fn() }} />)
    expect(chrome).toContain('打开 Artifacts，2 件作品')
    const html = render(items)
    expect(html).toContain('查看历史版本')
    expect(html).toContain('全部画板')
    expect(html).toContain('桌面首页 · 1440×900')
    expect(html).toContain('手机首页 · 390×844')
    expect(html).toContain('框选区域并带入对话')
    expect(html).toContain('添加项目文件')
    expect(html).not.toContain('<iframe')
  })

  it('HTML 交互预览也提供桌面和手机尺寸，与静态预览共用设备档位', () => {
    const page: ArtifactVersion = {
      title: '交互稿', kind: 'html', artifactId: 'page', versionId: 'page', path: 'page.html', createdAt: 4, runId: null
    }
    const html = render([page])
    expect(html).toContain('aria-label="预览尺寸"')
    expect(html).toContain('桌面 · 1440×900')
    expect(html).toContain('手机 · 390×844')
  })

  it('区分可编辑作品和同名快照，选择后才加载编辑器', () => {
    const editors: EditorArtifact[] = [
      { id: 'a', kind: 'design', title: '改版' },
      { id: 'b', kind: 'docs', title: '开发文档' },
      { id: 'c', kind: 'slides', title: '周报' }
    ]
    const html = render(items, undefined, editors)
    expect(html).toContain('新建作品')
    expect(html).toContain('可编辑作品')
    expect(html).toContain('会话快照')
    expect(html).toContain('开发文档 · 文档')
    expect(html).toContain('改版 · 设计稿')
    expect(html).toContain('周报 · 幻灯片')
    expect(html).not.toContain('关闭编辑器')
    const withoutSnapshots = render([], undefined, editors)
    expect(withoutSnapshots).not.toContain('这个会话还没有作品')
    expect(withoutSnapshots).toContain('选择作品继续编辑')
  })

  it('展示空状态和真实错误，避免加载失败被说成没有发布', () => {
    expect(render([])).toContain('这个会话还没有作品')
    const html = render([], '读取失败')
    expect(html).toContain('读取失败')
    expect(html).not.toContain('这个会话还没有作品')
  })

  it('文档复用 Markdown 阅读，不执行文档中的脚本', () => {
    const html = renderToStaticMarkup(<ArtifactDocument text={'# 阅读提纲\n\n<script>alert(1)</script>'} />)
    expect(html.replaceAll('<wbr/>', '')).toContain('阅读提纲')
    expect(html).toContain('源码')
    expect(html).not.toContain('<script>')
  })

  it('多画板等比适配宽度和高度，保留单像素点选和反向框选', () => {
    expect(artifactScale(boards, { width: 963, height: 700 })).toBe(0.5)
    expect(artifactScale(boards, { width: 2000, height: 514 })).toBe(0.5)
    expect(selectionBounds({ x: 99, y: 49 }, { x: 0, y: 10 })).toEqual({ x: 0, y: 10, width: 100, height: 40 })
    expect(selectionBounds({ x: 5, y: 6 }, { x: 5, y: 6 })).toEqual({ x: 5, y: 6, width: 1, height: 1 })
  })
})
