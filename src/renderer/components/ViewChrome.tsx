import { CollaborationEntry } from './CollaborationTree'
import type { CollaborationControls } from '../hooks/useSessionCollaboration'
import { ARTIFACT_COPY } from '../constants/artifact-copy'
import { SIDEBAR_PROJECT_COPY } from '../constants/sidebar-copy'
import { detectRendererPlatform, shortcutModifierLabel } from '../platform'
import { ActionTooltip, useActionTooltip } from './SidebarActionTooltip'
import { QuickQuota } from './QuickQuota'
import { Button } from './primitives/Button'
import { Icon } from './primitives/Icon'
import './remote-location.css'

interface ViewChromeProps {
  collaboration?: CollaborationControls
  cwd: string | null
  showSummary: boolean
  showPanel: boolean
  sidebarCollapsed?: boolean
  onToggleSidebar?: () => void
  // Absent for remote sessions: the pinned summary reads local git/turn evidence.
  onToggleSummary?: () => void
  onTogglePanel?: () => void
  onQuota?: () => void
  // The machine the Agent executes on. Remote hosts get a distinct pill so the
  // execution location is visible without a separate page or banner.
  machine?: { label: string; remote: boolean; state?: 'connected' | 'disconnected' | 'pairing' | 'unknown' }
  panelLabel?: string
  artifacts?: { count: number; open: () => void }
}

export function ViewChrome({
  cwd,
  showSummary,
  showPanel,
  sidebarCollapsed = false,
  onToggleSidebar,
  onToggleSummary,
  onTogglePanel,
  onQuota,
  machine = { label: '本机', remote: false },
  artifacts,
  collaboration,
  panelLabel = '右侧工作区'
}: ViewChromeProps) {
  const workspaceLabel = cwd?.split('/').filter(Boolean).at(-1) ?? '不绑定项目'
  const tooltip = useActionTooltip()
  const expandShortcut = `${shortcutModifierLabel(detectRendererPlatform())}B`
  return (
    <header className="topbar compact">
      <div className="tb-leading">
        {sidebarCollapsed && onToggleSidebar && (
          <button
            type="button"
            className="sb-chrome-circle sb-expand-btn"
            aria-label={SIDEBAR_PROJECT_COPY.expandSidebar}
            onClick={() => { tooltip.hide(); onToggleSidebar() }}
            {...tooltip.bind(SIDEBAR_PROJECT_COPY.expandSidebar, 'bottom', expandShortcut)}
          >
            <Icon name="sidebar" />
          </button>
        )}
        <div className="tb-thread" title={cwd ?? '当前会话未绑定工作目录'}>
          <Icon name="folder" />
          <span
            className={`execution-location ${machine.remote ? 'is-remote' : ''}`}
            data-state={machine.state}
            aria-label={`执行位置：${machine.label}`}
          >
            {machine.remote && <Icon name="server" />}
            {machine.label}
          </span>
          <b>{workspaceLabel}</b>
        </div>
      </div>
      <div className="tb-spacer" />
      <div className="tb-statusbar" aria-label="会话工具">
        {collaboration && <CollaborationEntry controls={collaboration} />}
        {artifacts && artifacts.count > 0 && (
          <Button size="sm" variant="quiet" aria-label={ARTIFACT_COPY.open(artifacts.count)} onClick={artifacts.open}>
            <Icon name="box" />{ARTIFACT_COPY.label} {artifacts.count}
          </Button>
        )}
        {onQuota && !machine.remote && <QuickQuota onDetails={onQuota} />}
        {onToggleSummary && <button
          type="button"
          className={`tb-action panel-pill summary-pill ${showSummary ? 'on' : ''}`}
          data-pinned-summary-toggle
          onClick={onToggleSummary}
          title={showSummary ? '收起摘要' : '显示摘要'}
          aria-label="切换固定摘要"
          aria-pressed={showSummary}
        >
          <Icon name="summary" />
          <span className="tb-action-label">摘要</span>
        </button>}
        {onTogglePanel && <button
          type="button"
          className={`tb-action panel-pill ${showPanel ? 'on' : ''}`}
          onClick={onTogglePanel}
          title={panelLabel}
          aria-label={panelLabel}
          aria-pressed={showPanel}
        >
          <Icon name="panel" />
          <span className="tb-action-label">面板</span>
        </button>}
      </div>
      <ActionTooltip tip={tooltip.tip} />
    </header>
  )
}
