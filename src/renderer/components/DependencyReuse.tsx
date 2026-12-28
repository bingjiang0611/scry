import { useState } from 'react'
import type { WorktreeToolsApi } from '@shared/worktree-tools'
import { worktreeCopy as copy } from '../constants/worktree-copy'
import { Notice } from './primitives/Notice'
import './worktree-tools.css'

export function DependencySwitch({ enabled, disabled, onChange }: {
  enabled: boolean
  disabled: boolean
  onChange: (enabled: boolean) => void
}) {
  return (
    <label className="worktree-reuse" title={copy.reuseHint}>
      <input type="checkbox" data-dependency-reuse checked={enabled} disabled={disabled}
        onChange={event => onChange(event.target.checked)} />
      <span>{copy.reuse}</span>
    </label>
  )
}

export function DependencyPreference({ repositoryId, enabled, disabled, configure, refresh }: {
  repositoryId: string
  enabled: boolean
  disabled: boolean
  configure: WorktreeToolsApi['configure']
  refresh: () => void
}) {
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const change = async (value: boolean) => {
    setPending(true)
    setError('')
    try {
      await configure({ repositoryId, action: 'reuse', enabled: value })
      refresh()
    } catch (reason) { setError(copy.fail(reason)) }
    finally { setPending(false) }
  }
  return <div className="workspace-reuse-setting">
    <DependencySwitch enabled={enabled} disabled={pending || disabled} onChange={value => void change(value)} />
    {error && <Notice tone="bad" size="sm" role="alert">{error}</Notice>}
  </div>
}
