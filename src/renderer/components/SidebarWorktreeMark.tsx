import { SIDEBAR_SESSION_COPY as copy } from '../constants/sidebar-copy'
import { Icon } from './primitives/Icon'

export function SidebarWorktreeMark() {
  return <span className="sb-worktree" role="img" aria-label={copy.worktree} title={copy.worktree}>
    <Icon name="branch" />
  </span>
}
