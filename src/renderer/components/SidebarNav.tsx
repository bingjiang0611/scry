import { Icon } from './primitives/Icon'
import { QUOTA_COPY } from '../constants/quota-copy'

export interface SidebarNavProps {
  onAnalytics?: () => void
  analyticsActive?: boolean
  onQuota?: () => void
  quotaActive?: boolean
  onMachines?: () => void
  machinesActive?: boolean
  onSkills?: () => void
  onMcp?: () => void
  onMetaPrompts?: () => void
  metaPromptsActive?: boolean
}

export function SidebarNav({
  onAnalytics, analyticsActive = false, onQuota, quotaActive = false, onMachines, machinesActive = false,
  onSkills, onMcp, onMetaPrompts, metaPromptsActive = false
}: SidebarNavProps): JSX.Element | null {
  if (!(onAnalytics || onQuota || onSkills || onMcp || onMetaPrompts || onMachines)) return null
  return (
    <nav className="sb-nav" aria-label="主要视图">
      {onAnalytics && (
        <button type="button" className={`sb-navitem ${analyticsActive ? 'active' : ''}`}
          aria-current={analyticsActive ? 'page' : undefined} onClick={onAnalytics}>
          <Icon name="overview" /> 分析
        </button>
      )}
      {onQuota && (
        <button type="button" className={`sb-navitem ${quotaActive ? 'active' : ''}`}
          aria-current={quotaActive ? 'page' : undefined} onClick={onQuota}>
          <Icon name="chart" /> {QUOTA_COPY.nav}
        </button>
      )}
      {onMachines && (
        <button type="button" className={`sb-navitem ${machinesActive ? 'active' : ''}`}
          aria-current={machinesActive ? 'page' : undefined} onClick={onMachines}>
          <Icon name="server" /> 机器
        </button>
      )}
      {onSkills && (
        <button type="button" className="sb-navitem" onClick={onSkills} title="Skills" aria-haspopup="dialog">
          <Icon name="box" /> 技能
        </button>
      )}
      {onMcp && (
        <button type="button" className="sb-navitem" onClick={onMcp} title="MCP" aria-haspopup="dialog" aria-label="MCP">
          <Icon name="cube" /> MCP
        </button>
      )}
      {onMetaPrompts && (
        <button type="button" className={`sb-navitem ${metaPromptsActive ? 'active' : ''}`}
          aria-current={metaPromptsActive ? 'page' : undefined} onClick={onMetaPrompts}>
          <Icon name="terminal" /> Meta Prompts
        </button>
      )}
    </nav>
  )
}
