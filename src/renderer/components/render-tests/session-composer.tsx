import * as shared from './shared'
import { HOST_QUEUE_COPY } from '../../constants/host-queue-copy'
import { QUEUE_COPY } from '../../constants/queue-copy'
import type { HostQueueActions } from '../chat-view/HostQueuePanel'
import type { HostQueueItem } from '../../hooks/host-queue-model'
const { describe, it, expect, renderToStaticMarkup, createRef, ChatView, filterSlashCommands, turn, RUN_CONTROL_PROPS, renderWelcome } = shared

const queueActions: HostQueueActions = {
  busyRunId: null,
  entryText: () => '继续检查',
  move: () => {},
  edit: () => {},
  steer: () => {},
  remove: () => {},
  requeue: () => {}
}

/** D1: the host owns the queue, so this row is host state, not a renderer payload. */
function hostQueueRow(over: Partial<HostQueueItem> = {}): HostQueueItem {
  return {
    runId: 'queued-render-1', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '继续检查',
    promptText: '继续检查', note: null, held: false, steerState: null, steerEvidence: null, steerReason: null,
    attachmentCount: 1, blocksLaterEntries: false, ...over
  }
}

describe('AssistantTurn 渲染：trace 树 / footer / 文件足迹', () => {
  it('ChatView 能把待跳转轮次标记成滚动目标', () => {
    const chatHtml = renderToStaticMarkup(
      <ChatView
        turns={[turn]}
        selectedId={null}
        scrollRef={createRef<HTMLDivElement>()}
        textareaRef={createRef<HTMLTextAreaElement>()}
        cwd="/tmp/project"
        recent={[]}
        agents={[]}
        selectedAgentId="claude"
        {...RUN_CONTROL_PROPS}
        runControls={{ model: { id: 'test-model' }, effort: 'high', permissionMode: 'default' }}
        input=""
        busy={false}
        draftAttachments={[]}
        queuedPrompts={[]}
        slashOpen={false}
        slashLoading={false}
        slashCmds={[]}
        slashSel={0}
        focusedTurnRunId="r1"
        onTurnRef={() => {}}
        onSelect={() => {}}
        onInput={() => {}}
        onChooseFolder={() => {}}
        onPickRecent={() => {}}
        onRemoveRecent={() => {}}
        onRetrySlash={() => {}}
        onPickSlash={() => {}}
        onSlashSel={() => {}}
        onHideSlash={() => {}}
        onSend={() => {}}
        onStop={() => {}}
        onPasteImages={() => {}}
        onPasteClipboardImage={() => {}}
        onRemoveDraftAttachment={() => {}}
        onRemoveQueuedPrompt={() => {}}
        onSelectAgent={() => {}}
        onRescan={() => {}}
      />
    )
    expect(chatHtml).toContain('data-run-id="r1"')
    expect(chatHtml).toContain('turn-jump-target')
    expect(chatHtml).toContain('aria-label="选择 Model 与 Effort"')
    expect(chatHtml).toContain('class="model-effort-model">Test Model · test-model')
    expect(chatHtml).toContain('class="model-effort-effort">高')
    expect(chatHtml).toContain('aria-label="权限"')
    const controls = chatHtml.match(/<div class="composer-controls"[\s\S]*?<div class="spacer"/u)?.[0] ?? ''
    const actions = chatHtml.match(/<div class="composer-action-controls"[\s\S]*?<button type="button" class="send"/u)?.[0] ?? ''
    expect(chatHtml).not.toContain('class="composer-top"')
    expect(chatHtml).not.toContain('class="composer-context"')
    expect(chatHtml).not.toContain('class="wdpick"')
    expect(controls).toContain('role="group"')
    expect(controls).toContain('aria-label="权限配置"')
    expect(controls).not.toContain('class="wdpick"')
    expect(controls).not.toContain('class="clipick"')
    expect(actions).toContain('class="clipick"')
    expect(actions).toContain('class="model-effort-picker"')
    expect(actions.indexOf('class="clipick"')).toBeLessThan(actions.indexOf('class="model-effort-picker"'))
    expect(chatHtml).toContain('aria-label="发送"')
    expect(chatHtml).toContain('M12 19V5m-7 7 7-7 7 7')
  })
it('Pi 完全访问必须由用户明确选择，不把唯一权限静默当成当前值', () => {
    const reason = '当前 Provider 不支持所选模型、推理强度或权限，请重新选择'
    const chatHtml = renderWelcome({
      selectedAgentId: 'pi:default',
      runControls: { permissionMode: 'default' },
      runControlCatalog: {
        models: [{ model: { id: 'pi-model' }, label: 'Pi', efforts: [] }],
        permissions: [{ id: 'full_access', label: '本机完全访问', description: '继承本机用户权限' }]
      },
      sendBlockedReason: reason,
      input: '准备发送'
    })

    expect(chatHtml).toContain('class="rc-value" aria-hidden="true">请选择权限</span>')
    expect(chatHtml).toContain('aria-description="请选择权限：当前 Provider 需要你明确选择一个受支持的权限模式"')
    expect(chatHtml).not.toContain('class="rc-value" aria-hidden="true">本机完全访问</span>')
    expect(chatHtml).toContain(reason)
    expect(chatHtml).toContain('composer-status is-blocked')
    expect(chatHtml).toMatch(/class="send"[^>]*disabled=""/)
  })
it('Composer 直接说明阻塞发送的原因，并关联输入与发送按钮', () => {
    const reason = '当前 Provider 不可发送'
    const chatHtml = renderWelcome({ input: '保留这份草稿', sendBlockedReason: reason })
    const statusId = chatHtml.match(/id="([^"]+)"[^>]*class="[^"]*composer-status/u)?.[1] ?? ''
    const sendButton = chatHtml.match(/<button[^>]*class="send"[^>]*>/u)?.[0] ?? ''
    expect(statusId).not.toBe('')
    expect(chatHtml).toContain('role="status"')
    expect(chatHtml).toContain(reason)
    expect(chatHtml).toContain(`aria-describedby="${statusId}"`)
    expect(sendButton).toContain(`aria-describedby="${statusId}"`)
    expect(sendButton).toContain(`title="${reason}"`)
    expect(sendButton).toContain('disabled=""')
  })
it('发送失败后展示精确错误，不用静默吞掉点击结果', () => {
    const chatHtml = renderWelcome({
      input: '保留这份草稿',
      composerError: 'Provider 启动失败：认证已过期'
    })
    const statusId = chatHtml.match(/id="([^"]+)"[^>]*class="[^"]*composer-status is-error/u)?.[1] ?? ''
    expect(statusId).not.toBe('')
    expect(chatHtml).toContain('composer-status is-error')
    expect(chatHtml).toContain('role="alert"')
    expect(chatHtml).toContain('Provider 启动失败：认证已过期')
    expect(chatHtml).toContain(`aria-describedby="${statusId}"`)
    expect(chatHtml).not.toMatch(/class="send"[^>]*disabled=""/)
  })
it('可选模型后台读取时保持自动模型语义，不把 composer 伪装成阻塞态', () => {
    const chatHtml = renderWelcome({
      agents: [{
        id: 'claude', name: 'Claude Code', bin: 'claude', path: '/usr/local/bin/claude',
        health: { state: 'ready', transport: 'Agent SDK' }
      }],
      runControlsLoading: true,
      runControlCatalog: {
        models: [],
        permissions: RUN_CONTROL_PROPS.runControlCatalog.permissions
      }
    })

    expect(chatHtml).toMatch(/aria-label="选择 Model 与 Effort"[^>]*aria-busy="true"/)
    expect(chatHtml).toContain('自动模型')
    expect(chatHtml).toContain('正在后台读取可选模型；当前使用 Provider 默认模型')
    expect(chatHtml).not.toContain('读取模型…')
    expect(chatHtml).not.toContain('composer-status')
    expect(chatHtml).not.toContain('当前 Provider 不可发送；草稿会保留')
    expect(chatHtml).toContain('aria-label="发送"')
  })
it('缓存选择失效时说明原因并禁用发送', () => {
    const reason = '最后已知模型目录不包含当前模型、推理强度或权限，请重新选择'
    const chatHtml = renderWelcome({ input: '准备发送', sendBlockedReason: reason })

    expect(chatHtml).toContain('composer-status is-blocked')
    expect(chatHtml).toContain(reason)
    expect(chatHtml).toMatch(/class="send"[^>]*disabled=""/)
  })
it('Provider 确认不可用时在 Composer 展示探测错误', () => {
    const reason = '版本探测被信号 SIGKILL 终止'
    const chatHtml = renderWelcome({
      agents: [{
        id: 'claude', name: 'Claude Code', bin: 'claude', path: '/usr/local/bin/claude',
        health: { state: 'unavailable', transport: 'Agent SDK', lastError: 'CLI 不可用' }
      }],
      runControlsLoading: true,
      sendBlockedReason: reason,
      input: '准备发送'
    })
    expect(chatHtml).toContain('composer-status is-blocked')
    expect(chatHtml).toContain(reason)
    expect(chatHtml).not.toContain('当前 Provider 不可发送；草稿会保留')
  })
it('切换会话时保持无提示加载态，不闪过新会话引导页或旧 transcript', () => {
    const chatHtml = renderWelcome({
      sessionLoading: true,
      turns: [{ ...turn, runId: 'old-run', userText: '旧会话内容' }],
      input: '目标会话自己的草稿'
    })

    expect(chatHtml).toContain('aria-busy="true"')
    expect(chatHtml).not.toContain('正在打开对话')
    expect(chatHtml).not.toContain('草稿已保留')
    expect(chatHtml).not.toContain('开始一次可追溯执行')
    expect(chatHtml).not.toContain('旧会话内容')
    expect(chatHtml).toContain('目标会话自己的草稿')
    expect(chatHtml).toMatch(/class="send"[^>]*disabled=""/)
  })
it('斜杠菜单只展示当前输入匹配项，且标题不展示数量', () => {
    const commands = [
      { name: 'browser-use', description: 'Browser automation' },
      { name: 'code-fix', description: 'Fix code' },
      { name: 'nextcr-code-review', description: 'Review code' }
    ]
    expect(filterSlashCommands('/code', commands).map((command) => command.name)).toEqual([
      'code-fix',
      'nextcr-code-review'
    ])

    const chatHtml = renderWelcome({
      cwd: '/tmp/project',
      agents: [{
        id: 'claude',
        name: 'Claude Code',
        bin: 'claude',
        path: '/usr/local/bin/claude',
        version: '2.1.170',
        transport: 'local-cli',
        health: { state: 'ready', transport: 'local-cli' }
      }],
      input: '/code',
      slashOpen: true,
      slashCmds: commands
    })
    expect(chatHtml).toContain('<span>Commands</span>')
    expect(chatHtml).toContain('<h2 class="empty-state-title" dir="auto">新会话</h2>')
    expect(chatHtml).toContain('在「project」发出第一条消息')
    expect(chatHtml).not.toContain('welcome-provider-field')
    expect(chatHtml).not.toContain('Provider 可用')
    expect(chatHtml).not.toContain('重新扫描 PATH')
    expect(chatHtml).toContain('data-agent-id="claude"')
    expect(chatHtml).toContain('class="provider-glyph" data-provider="claude"')
    expect(chatHtml).not.toContain('class="welcome-context"')
    expect(chatHtml).toContain('/tmp/project')
    expect(chatHtml).not.toContain('运行上下文')
    expect(chatHtml).not.toContain('最近工作目录')
    expect(chatHtml).not.toContain('告诉 Agent 要完成什么')
    expect(chatHtml).not.toContain('welcome-composer-heading')
    expect(chatHtml).toContain('aria-label="描述任务"')
    expect(chatHtml).not.toContain('Commands ·')
    expect(chatHtml).not.toContain('browser-use')
    expect(chatHtml).toContain('code-fix')
    expect(chatHtml).toContain('nextcr-code-review')
  })
it('ChatView 不在空态展示 Provider 探测和健康状态', () => {
    const html = renderWelcome({
      selectedAgentId: 'pi:25f2d533d0a8b391',
      agents: [{
        id: 'claude',
        name: 'Claude Code',
        bin: 'claude',
        path: '/usr/local/bin/claude',
        health: { state: 'unavailable', transport: 'Agent SDK' }
      }, {
        id: 'pi:25f2d533d0a8b391',
        name: 'Pi · pi-agent',
        bin: 'pi-agent',
        path: '/Users/example/dev-agent/pi-agent/bin/pi-agent',
        health: { state: 'ready', transport: 'JSONL RPC subprocess' }
      }]
    })

    expect(html).toContain('<h2 class="empty-state-title" dir="auto">新会话</h2>')
    expect(html).toContain('data-agent-id="pi:25f2d533d0a8b391"')
    expect(html).toContain('class="provider-glyph" data-provider="pi"')
    expect(html).not.toContain('Provider 可用')
    expect(html).not.toContain('Provider 不可用')
    expect(html).not.toContain('data-health=')
    expect(html).not.toContain('重新扫描 PATH')
    expect(html).not.toContain('/usr/local/bin/claude')
  })
it('ChatView 渲染宿主队列和图片附件', () => {
    const chatHtml = renderToStaticMarkup(
      <ChatView
        turns={[{ ...turn, attachments: [{ kind: 'image', name: 'sent.png', mimeType: 'image/png', dataBase64: 'aQ==' }] }]}
        selectedId={null}
        scrollRef={createRef<HTMLDivElement>()}
        textareaRef={createRef<HTMLTextAreaElement>()}
        cwd="/tmp/project"
        recent={[]}
        agents={[]}
        selectedAgentId="claude"
        agentLocked
        {...RUN_CONTROL_PROPS}
        input=""
        busy
        draftAttachments={[
          { id: 'draft-1', kind: 'image', name: 'draft.png', mimeType: 'image/png', dataBase64: 'aQ==', previewUrl: 'data:image/png;base64,aQ==' }
        ]}
        hostQueue={{ status: 'ready', items: [hostQueueRow()] }}
        hostQueueActions={queueActions}
        steerBlockedReason={null}
        editingQueuedRunId={null}
        onCancelQueuedRunEdit={() => {}}
        slashOpen={false}
        slashLoading={false}
        slashCmds={[]}
        slashSel={0}
        onSelect={() => {}}
        onInput={() => {}}
        onChooseFolder={() => {}}
        onPickRecent={() => {}}
        onRemoveRecent={() => {}}
        onRetrySlash={() => {}}
        onPickSlash={() => {}}
        onSlashSel={() => {}}
        onHideSlash={() => {}}
        onSend={() => {}}
        onStop={() => {}}
        onPasteImages={() => {}}
        onPasteClipboardImage={() => {}}
        onRemoveDraftAttachment={() => {}}
        onRemoveQueuedPrompt={() => {}}
        onSelectAgent={() => {}}
        onRescan={() => {}}
      />
    )
    expect(chatHtml).toContain('运行中')
    expect(chatHtml).toContain(HOST_QUEUE_COPY.title)
    expect(chatHtml).toContain(HOST_QUEUE_COPY.hint)
    expect(chatHtml).toContain('queue-count">1')
    expect(chatHtml).toContain(`aria-label="${HOST_QUEUE_COPY.removeLabel(1)}"`)
    expect(chatHtml).toContain('class="queue-item is-next"')
    expect(chatHtml).toContain(`aria-label="${HOST_QUEUE_COPY.steerLabel(1)}"`)
    expect(chatHtml).toContain('title="当前状态暂不能切换 Agent"')
    expect(chatHtml).toMatch(/class="clibtn"[^>]*disabled=""/)
    expect(chatHtml).toMatch(/aria-label="选择 Model 与 Effort"(?![^>]*disabled)/)
    expect(chatHtml).toMatch(/aria-label="权限"(?![^>]*disabled)/)
    expect(chatHtml).toContain('继续检查')
    expect(chatHtml).toContain('draft.png')
    expect(chatHtml).toContain('aria-label="放大查看图片 sent.png"')
    expect(chatHtml).not.toContain('<figcaption>sent.png</figcaption>')
    expect(chatHtml).toContain('class="user-attachment"')
    expect(chatHtml.match(/<img[^>]*loading="lazy"[^>]*decoding="async"/g)?.length).toBe(2)
    expect(chatHtml).toContain('加入队列')
  })
it('编辑宿主队列时行内动作让位给取消编辑，并说明会自动跳过这条', () => {
    const items = [
      hostQueueRow({ runId: 'queued-1', position: 1, positionLabel: HOST_QUEUE_COPY.position(1), text: '第一条', promptText: '第一条', attachmentCount: 0 }),
      hostQueueRow({ runId: 'queued-2', position: 2, positionLabel: HOST_QUEUE_COPY.position(2), text: '第二条', promptText: '第二条', attachmentCount: 0 })
    ]
    const editing = renderWelcome({
      busy: true,
      hostQueue: { status: 'ready', items },
      hostQueueActions: queueActions,
      editingQueuedRunId: 'queued-1',
      input: '第一条',
      onCancelQueuedRunEdit: () => {}
    })
    expect(editing).toContain('class="queue-item is-editing"')
    expect(editing).toContain(HOST_QUEUE_COPY.editingHint(1))
    expect(editing).toContain(HOST_QUEUE_COPY.cancelEdit)
    expect(editing).not.toContain(`aria-label="${HOST_QUEUE_COPY.editLabel(1)}"`)
    expect(editing).toContain(`aria-label="${HOST_QUEUE_COPY.editLabel(2)}"`)
    expect(editing).toContain('class="queue-item is-next"')
    expect(editing.indexOf('is-next')).toBeGreaterThan(editing.indexOf('is-editing'))

    // A filled composer is not silently replaced: the edit action explains why it is refused.
    const blocked = renderWelcome({
      busy: true,
      hostQueue: { status: 'ready', items },
      hostQueueActions: queueActions,
      editingQueuedRunId: null,
      input: '正在输入',
      onCancelQueuedRunEdit: () => {}
    })
    const editButton = blocked.match(/<button[^>]*queue-edit[^>]*>/)?.[0] ?? ''
    expect(editButton).toContain('disabled')
    expect(blocked).toContain(QUEUE_COPY.editTitleDraft)
    expect(blocked).toContain(`aria-label="${HOST_QUEUE_COPY.editLabel(1)}"`)
  })

  it('新建会话居中渲染双行卡，并把工作区上下文并入输入框上方同一行', () => {
    const html = renderWelcome({
      cwd: '/repo/scry',
      workspaceContext: <div className="workspace-composer-context">工作区与分支</div>
    })
    expect(html).toContain('data-centered="true"')
    expect(html).toContain('class="composer-new-heading">准备处理什么？</h1>')
    expect(html).toContain('data-composer-layout="card"')
    const contextIndex = html.indexOf('class="composer-context"')
    const workspaceIndex = html.indexOf('class="workspace-composer-context"')
    const shellIndex = html.indexOf('class="composer-shell evidence-composer-shell"')
    expect(contextIndex).toBeGreaterThan(-1)
    expect(workspaceIndex).toBeGreaterThan(contextIndex)
    expect(workspaceIndex).toBeLessThan(shellIndex)
  })

  it('对话中底置渲染单行胶囊，多行自动展开，运行中空草稿切为停止按钮', () => {
    const idlePill = renderWelcome({ turns: [turn], hasSelectedSession: true, input: '' })
    expect(idlePill).not.toContain('data-centered="true"')
    expect(idlePill).toContain('data-composer-layout="pill"')
    expect(idlePill).not.toContain('data-expanded="true"')

    const multiline = renderWelcome({ turns: [turn], hasSelectedSession: true, input: '第一行\n第二行' })
    expect(multiline).toContain('data-composer-layout="pill"')
    expect(multiline).toContain('data-expanded="true"')

    const busyIdle = renderWelcome({ turns: [{ ...turn, done: false }], hasSelectedSession: true, busy: true, input: '' })
    expect(busyIdle).toContain('class="send is-stop run-status-stop"')
    expect(busyIdle).toContain('aria-label="停止本轮"')

    const busyTyping = renderWelcome({ turns: [{ ...turn, done: false }], hasSelectedSession: true, busy: true, input: '排队消息' })
    expect(busyTyping).toContain('composer-stop-inline run-status-stop')
    expect(busyTyping).toContain('class="send is-queue"')
    expect(busyTyping).toContain('aria-label="加入队列"')
  })

  it('扫描中与版本建议不渲染阻断横幅；有宿主队列时发送键显示加入队列；远端编辑本机待交付显示正确提示', () => {
    const scanning = renderWelcome({
      agents: [],
      agentsScanning: true,
      sendBlockedReason: '正在检测本机 Provider，暂不能发送',
      input: '草稿'
    })
    expect(scanning).not.toContain('composer-attention')
    expect(scanning).toContain('is-scanning')

    const advisory = renderWelcome({
      agents: [{
        id: 'codex', name: 'Codex', bin: 'codex', path: '/usr/local/bin/codex',
        compatibility: {
          status: 'graceful',
          observedVersion: '0.140.0',
          matchedRange: '>=0.140.0 <0.150.0',
          recommendedRange: '>=0.150.0',
          reason: '缺少流式字段',
          source: 'bundled',
          manifestUpdatedAt: '2026-12-01'
        }
      }],
      selectedAgentId: 'codex',
      input: '可正常发送'
    })
    expect(advisory).not.toContain('composer-attention')
    expect(advisory).toContain('clibtn-advisory-dot')

    const queuedOnly = renderWelcome({
      turns: [turn],
      hasSelectedSession: true,
      busy: false,
      input: '跟在后面',
      hostQueue: {
        status: 'ready',
        items: [{
          runId: 'q-1', position: 1, positionLabel: '第 1 条', text: '已有排队', promptText: '已有排队',
          attachmentCount: 0, held: false, steerState: null, steerEvidence: null, steerReason: null, note: null, blocksLaterEntries: false
        }]
      }
    })
    expect(queuedOnly).toContain('aria-label="加入队列"')

    const remoteOutboxEdit = renderWelcome({
      turns: [turn],
      hasSelectedSession: true,
      busy: true,
      input: '改写本机待交付',
      hostQueue: { status: 'ready', items: [] },
      queuedPrompts: [{
        messageId: 'm-1', text: '旧文本', attachments: [], request: {},
        submission: { context: { cwd: '/repo', providerId: 'claude' }, prompt: '旧文本', mode: 'queue' }
      }],
      editingQueuedId: 'm-1'
    })
    expect(remoteOutboxEdit).toContain(QUEUE_COPY.editingHint(1))

    // P2: when inline saveEdit is wired, an existing main composer draft no longer blocks editing a queued row.
    const inlineEditableWithDraft = renderWelcome({
      turns: [turn],
      hasSelectedSession: true,
      busy: true,
      input: '主框里正在写的草稿',
      hostQueue: {
        status: 'ready',
        items: [{
          runId: 'q-inline', position: 1, positionLabel: '第 1 条', text: '排队原正文', promptText: '排队原正文',
          attachmentCount: 0, held: false, steerState: null, steerEvidence: null, steerReason: null, note: null, blocksLaterEntries: false
        }]
      },
      hostQueueActions: {
        busyRunId: null,
        entryText: () => '排队原正文',
        move: () => {},
        edit: () => {},
        saveEdit: async () => true,
        steer: () => {},
        remove: () => {},
        requeue: () => {}
      }
    })
    expect(inlineEditableWithDraft).toContain('composer-tray')
    expect(inlineEditableWithDraft).not.toContain(QUEUE_COPY.editTitleDraft)
  })
})