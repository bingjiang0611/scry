import { createRef } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { WorkspacePrepareProgress } from '@shared/workspace-selection'
import { WorktreeSetupCard } from './WorktreeSetupCard'
import { ChatView } from './ChatView'
import { workspaceCopy as copy } from '../constants/workspace-copy'

const baseProgress = (overrides: Partial<WorkspacePrepareProgress> = {}): WorkspacePrepareProgress => ({
  operationId: '11111111-1111-4111-8111-111111111111',
  repositoryId: 'a'.repeat(64),
  stage: 'preparing',
  workspacePrepared: false,
  cancellable: true,
  details: ['准备分支 scry/demo'],
  branch: 'scry/demo',
  baseRef: 'main',
  updatedAt: 1000,
  ...overrides
})

describe('WorktreeSetupCard', () => {
  it('keeps verification visibly pending until the workspace is confirmed', () => {
    const html = renderToStaticMarkup(
      <WorktreeSetupCard progress={baseProgress({ stage: 'verifying', workspacePrepared: true, cancellable: false })} />
    )
    expect(html).toContain('正在核对工作区')
    expect(html).not.toContain('已复用')
    expect(html).not.toContain(copy.cancelSetup)
  })

  it('distinguishes preparing, skipped and verified dependency reuse', () => {
    const render = (dependencies?: WorkspacePrepareProgress['dependencies']) => renderToStaticMarkup(
      <WorktreeSetupCard progress={baseProgress({ stage: 'dependencies', workspacePrepared: true, dependencies })} />
    )
    expect(render()).toContain('正在复用可用的依赖')
    expect(render({ status: 'skipped', reason: 'disabled' })).toContain('创建时未复用依赖（当时已关闭依赖复用）')
    expect(render({ status: 'reused', source: 'cache', files: 33, bytes: 500 })).toContain('从缓存复用了 33 个依赖文件')
  })

  it('renders preparing stage without a fabricated checkout percentage', () => {
    const html = renderToStaticMarkup(
      <WorktreeSetupCard progress={baseProgress()} onCancel={() => {}} />
    )
    expect(html).toContain(copy.creatingWorktree)
    expect(html).toContain(copy.stepPreparingWorkspace)
    expect(html).toContain(copy.stepCheckingOutFiles)
    expect(html).toContain(copy.moreDetails)
    expect(html).toContain(copy.cancelSetup)
    expect(html).not.toContain('role="progressbar"')
    expect(html).not.toContain('%')
  })

  it('renders indeterminate progress bar when checking out before Git reports a real percent', () => {
    const html = renderToStaticMarkup(
      <WorktreeSetupCard
        progress={baseProgress({ stage: 'checking_out', workspacePrepared: true })}
        onCancel={() => {}}
      />
    )
    expect(html).toContain('role="progressbar"')
    expect(html).toContain('is-indeterminate')
    expect(html).not.toContain('worktree-setup-percent')
  })

  it('renders determinate percentage and disables cancel once handoff or cancellation begins', () => {
    const html = renderToStaticMarkup(
      <WorktreeSetupCard
        progress={baseProgress({
          stage: 'checking_out',
          workspacePrepared: true,
          checkout: { completed: 64, total: 100, percent: 64 },
          cancellable: false
        })}
        cancelling
        onCancel={() => {}}
      />
    )
    expect(html).toContain(copy.cancellingWorktree)
    expect(html).toContain('aria-valuenow="64"')
    expect(html).toContain('64%')
    expect(html).toContain(copy.cancellingSetup)
    expect(html).toContain('disabled=""')
  })

  it('integrates into ChatView for remote/local worktree setup and switches composer to waiting state', () => {
    const html = renderToStaticMarkup(
      <ChatView
        turns={[]}
        selectedId={null}
        scrollRef={createRef<HTMLDivElement>()}
        textareaRef={createRef<HTMLTextAreaElement>()}
        cwd="/workspace"
        recent={[]}
        agents={[]}
        selectedAgentId="claude"
        runControls={{ permissionMode: 'default' }}
        runControlCatalog={{ models: [], permissions: [] }}
        input="draft stays durable in store"
        busy={false}
        draftAttachments={[]}
        queuedPrompts={[]}
        slashOpen={false}
        slashLoading={false}
        slashCmds={[]}
        slashSel={0}
        onSelect={vi.fn()}
        onInput={vi.fn()}
        onChooseFolder={vi.fn()}
        onPickRecent={vi.fn()}
        onRemoveRecent={vi.fn()}
        onRetrySlash={vi.fn()}
        onPickSlash={vi.fn()}
        onSlashSel={vi.fn()}
        onHideSlash={vi.fn()}
        onSend={vi.fn()}
        onStop={vi.fn()}
        onPasteImages={vi.fn()}
        onPasteClipboardImage={vi.fn()}
        onRemoveDraftAttachment={vi.fn()}
        onRemoveQueuedPrompt={vi.fn()}
        onSelectAgent={vi.fn()}
        onRunModel={vi.fn()}
        onRunEffort={vi.fn()}
        onPermissionMode={vi.fn()}
        workspaceSetup={{
          prompt: '新建功能分支并实现',
          progress: baseProgress({
            stage: 'checking_out',
            workspacePrepared: true,
            checkout: { completed: 25, total: 50, percent: 50 }
          }),
          onCancel: vi.fn()
        }}
      />
    )
    expect(html).toContain('新建功能分支并实现')
    expect(html).toContain(copy.creatingWorktree)
    expect(html).toContain('50%')
    expect(html).toContain(copy.waitingForWorktreeSetup)
    expect(html).toContain('is-worktree-waiting')
    expect(html).not.toContain('今天想在')
    // Real textarea DOM value stays durable until ACK (masked visually by waiting overlay).
    expect(html).toContain('draft stays durable in store')
  })
})
