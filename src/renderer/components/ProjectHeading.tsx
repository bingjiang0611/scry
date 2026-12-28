import { useRef, useState, type ReactNode } from 'react'
import { PROJECT_CHAT_COPY as copy } from '../constants/project-chat-copy'
import { ipcErrorMessage } from '../constants/ipc-error-copy'
import { CutText } from './primitives/CutText'
import { Icon } from './primitives/Icon'
import { IconButton } from './primitives/IconButton'
import { Notice } from './primitives/Notice'
import './project-heading.css'

export function ProjectHeading({
  name, label, active, current = active, expanded, count, pinned, projectPath, host, onToggle, onOpen, toggleDisabled = false
}: {
  name: string
  label: string
  active: boolean
  current?: boolean
  expanded: boolean
  count: number
  pinned?: boolean
  projectPath?: string
  host?: ReactNode
  onToggle: () => void
  onOpen?: () => void | Promise<void>
  toggleDisabled?: boolean
}) {
  const [opening, setOpening] = useState(false)
  const [error, setError] = useState<string>()
  const latest = useRef(0)
  const open = async () => {
    if (!onOpen) return
    const request = ++latest.current
    setOpening(true)
    setError(undefined)
    try { await onOpen() }
    catch (reason) { if (request === latest.current) setError(copy.openFailed(ipcErrorMessage(reason))) }
    finally { if (request === latest.current) setOpening(false) }
  }
  return <>
    <IconButton className="sb-proj-toggle" size="sm" aria-expanded={expanded} title={expanded ? copy.collapse(name) : copy.expand(name)}
      label={expanded ? copy.collapse(label) : copy.expand(label)} disabled={toggleDisabled} onClick={onToggle}>
      <Icon name={expanded ? 'chevronDown' : 'chevronRight'} />
    </IconButton>
    <button type="button" className={`sb-proj-head${active ? ' on' : ''}`} aria-label={label}
      aria-current={current && onOpen ? 'page' : undefined} aria-busy={opening || undefined}
      title={onOpen ? copy.open(name) : undefined} data-project-path={projectPath}
      disabled={!onOpen} onClick={open}>
      <Icon name="folder" className="sb-project-folder" />
      <CutText text={name} mode="middle" className="pname" />
      {!expanded && count > 0 && <span className="sb-proj-count">{count}</span>}
      {host}
      {pinned && <Icon name="pin" className="sb-project-pin" />}
    </button>
    {error && <Notice role="alert" className="sb-proj-error" size="sm" tone="bad">{error}</Notice>}
  </>
}
