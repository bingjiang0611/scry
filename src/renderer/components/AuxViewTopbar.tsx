import { detectRendererPlatform, shortcutModifierLabel } from '../platform'
import { AUX_VIEW_COPY } from '../constants/aux-view-copy'
import { SIDEBAR_PROJECT_COPY } from '../constants/sidebar-copy'
import { ActionTooltip, useActionTooltip } from './SidebarActionTooltip'
import { Button } from './primitives/Button'
import { Icon } from './primitives/Icon'

export function AuxViewTopbar({
  sidebarCollapsed = false,
  onToggleSidebar,
  onBack
}: {
  sidebarCollapsed?: boolean
  onToggleSidebar?: () => void
  onBack?: () => void
}) {
  const tooltip = useActionTooltip()
  const expandShortcut = `${shortcutModifierLabel(detectRendererPlatform())}B`
  return (
    <header className="topbar compact aux-view-topbar">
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
        {onBack && (
          <Button variant="quiet" size="sm" className="aux-back-btn" aria-label={AUX_VIEW_COPY.backLabel} onClick={onBack}>
            <Icon name="arrowLeft" />{AUX_VIEW_COPY.back}
          </Button>
        )}
      </div>
      <div className="tb-spacer" />
      <ActionTooltip tip={tooltip.tip} />
    </header>
  )
}
