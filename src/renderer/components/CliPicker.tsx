import { useEffect, useId, useRef } from 'react'
import { usePickerOpen, useMenuDismiss, type PickerOpenProps } from './picker-state'
import { OverlayPortal } from './OverlayPortal'
import { useOverlayDismiss, useOverlayPosition } from '../hooks/useOverlayPosition'
import { isPiAgentProfileId, isRotomAgentProfileId, providerIdForAgentId } from '@shared/runtime'
import { AGENT_PICKER_COPY } from '../constants/agent-picker-copy'
import { COMPOSER_ATTENTION_COPY } from '../constants/composer-attention-copy'
import { PI_PICKER_COPY } from '../constants/copy'
import { providerCompatibilityNotice } from '../hooks/integration-model'
import { basename } from '../format'
import type { DetectedAgent } from '../env'
import { Icon } from './primitives/Icon'
import { EmptyState } from './primitives/EmptyState'
import { TurningIcon } from './primitives/TurningIcon'
import { ProviderGlyph } from './ProviderGlyph'
import { MenuCheck, MenuItem, MenuLabel, MenuSeparator } from './primitives/Menu'
import { moveMenuFocus } from './WorkdirPicker'

export interface AgentProviderGroup {
  id: string
  agents: DetectedAgent[]
}

export function groupAgentsByProvider(agents: DetectedAgent[]): AgentProviderGroup[] {
  const groups = new Map<string, DetectedAgent[]>()
  for (const agent of agents) {
    const id = providerIdForAgentId(agent.id) ?? agent.id
    groups.set(id, [...(groups.get(id) ?? []), agent])
  }
  return [...groups].map(([id, groupedAgents]) => ({ id, agents: groupedAgents }))
}

function isDetectedPiProfile(id: string): boolean {
  return id === 'pi' || id === 'pi:default' || id === 'pi:rotom'
}

function isLocalLauncherPath(path: string): boolean {
  return path.startsWith('/') || path.startsWith('\\\\') || /^[A-Za-z]:[\\/]/.test(path)
}

export function piProfileName(agent: DetectedAgent): string {
  if (agent.id === 'pi:default') return PI_PICKER_COPY.nativePi
  return agent.name.replace(/^Pi\s*·\s*/, '') || basename(agent.path)
}

function legacyRegistration(agent: DetectedAgent): boolean {
  return isPiAgentProfileId(agent.registrationId) && agent.id === agent.registrationId.replace(/^pi:/, 'rotom:')
}

function removableProfiles(agents: DetectedAgent[]) {
  return agents.flatMap((agent) => {
    if (!isLocalLauncherPath(agent.path)) return []
    if (isPiAgentProfileId(agent.id)) return [{ id: agent.id, label: PI_PICKER_COPY.removeLabel(piProfileName(agent)) }]
    const id = agent.registrationId
    if (!id || !isRotomAgentProfileId(agent.id) || agent.id === 'rotom:default') return []
    if (id === agent.id) return [{ id, label: PI_PICKER_COPY.removeRotom(agent.name) }]
    return legacyRegistration(agent) ? [{ id, label: PI_PICKER_COPY.removeLegacyPi(agent.name) }] : []
  })
}

// Remote agents use `${providerId}:${profile}` ids; the prefix still names the Provider.
function agentGlyphProvider(agentId: string) {
  return providerIdForAgentId(agentId) ?? providerIdForAgentId(agentId.split(':')[0])
}

export function CliPicker({
  agents,
  selectedId,
  onSelect,
  onAddPi,
  onRemovePi,
  onRescan,
  scanning = false,
  scanFailed = false,
  scopeLabel = '本机 Agent',
  unavailableIds,
  disabled = false,
  open: controlledOpen,
  onOpenChange
}: {
  agents: DetectedAgent[]
  selectedId: string
  onSelect: (id: string) => void
  // Local-only management actions. A remote host owns its own Provider install,
  // so the remote composer omits them instead of offering actions that cannot apply.
  onAddPi?: () => void
  onRemovePi?: (id: string) => void
  onRescan?: () => void
  scanning?: boolean
  scanFailed?: boolean
  scopeLabel?: string
  // Listed but not selectable, e.g. a remote Provider the host reports unavailable.
  unavailableIds?: ReadonlySet<string>
  disabled?: boolean
} & PickerOpenProps) {
  const [open, setOpen] = usePickerOpen(controlledOpen, onOpenChange)
  const menuId = useId()
  const pickerRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const sel = agents.find((a) => a.id === selectedId)
  const selectedProvider = agentGlyphProvider(sel?.id ?? selectedId)
  const selectedAdvisory = providerCompatibilityNotice(sel)
  const piProfiles = agents.filter((agent) => providerIdForAgentId(agent.id) === 'pi')
  const detectedPiByPath = new Map(piProfiles
    .filter((agent) => isLocalLauncherPath(agent.path) && (agent.id === 'pi:default' || agent.id === 'pi:rotom'))
    .map((agent) => [agent.path, agent]))
  const selectedPi = piProfiles.find((agent) => agent.id === selectedId)
  // Main supplies canonical paths. Collapse only detected/saved launcher aliases;
  // keep a selected historical ID visible without silently switching the session.
  const piAgents = piProfiles.filter((agent) => {
    const detected = detectedPiByPath.get(agent.path)
    if (!detected) return true
    const representative = selectedPi?.path === agent.path ? selectedPi : detected
    return agent.id === representative.id
  })
  const codeAgents = agents.filter((agent) => providerIdForAgentId(agent.id) !== 'pi')
  const registrations = onRemovePi ? removableProfiles(agents) : []
  const hasManagementActions = !disabled && Boolean(onAddPi || onRescan || registrations.length > 0)
  useEffect(() => {
    if (disabled) setOpen(false)
  }, [disabled])
  // 关闭菜单时把焦点从即将卸载的选项退回触发器，避免焦点落到 body。
  const dismissMenu = (): void => {
    if (pickerRef.current?.contains(document.activeElement) || menuRef.current?.contains(document.activeElement)) buttonRef.current?.focus()
    setOpen(false)
  }
  useMenuDismiss({ open: open && !disabled, close: dismissMenu, rootRef: pickerRef, triggerRef: buttonRef, menuRef })
  // 面板从 composer 向上开；空间不够时翻到下方，再不够就封顶滚动。
  const agentMenuPosition = useOverlayPosition({ open: open && !disabled, anchor: buttonRef.current, placement: 'top-start', capHeight: true })
  useOverlayDismiss({ open: open && !disabled, close: dismissMenu, anchor: buttonRef.current, insets: agentMenuPosition.insets, floatingRef: menuRef })
  return (
    <div className="clipick" ref={pickerRef}>
      <button
        ref={buttonRef}
        className={`clibtn${scanning && !sel ? ' is-scanning' : ''}`}
        data-agent-id={selectedId}
        onClick={() => setOpen((o) => !o)}
        disabled={disabled}
        title={disabled ? AGENT_PICKER_COPY.switchUnavailable : selectedAdvisory ?? AGENT_PICKER_COPY.selectNext}
        aria-busy={scanning || undefined}
        aria-expanded={open}
        aria-controls={menuId}
        aria-haspopup="listbox"
      >
        <span className="agicon">
          {scanning && !sel
            ? <TurningIcon busy />
            : selectedProvider ? <ProviderGlyph provider={selectedProvider} /> : <Icon name="cube" />}
        </span>
        <span title={sel?.name ?? AGENT_PICKER_COPY.fallbackName}>
          {scanning && !sel ? COMPOSER_ATTENTION_COPY.agentScanning : sel?.name ?? AGENT_PICKER_COPY.fallbackName}
        </span>
        {selectedAdvisory && <span className="clibtn-advisory-dot" aria-hidden="true" />}
        <Icon name={disabled ? 'lock' : 'chevronDown'} className="chev" />
      </button>
      {open && !disabled && (
        <OverlayPortal>
        <div id={menuId} ref={(node) => { menuRef.current = node; agentMenuPosition.setFloating(node) }} className="menu-surface menu climenu" role="listbox"
          style={{ ...agentMenuPosition.floatingStyles, transformOrigin: 'bottom left' }}
          aria-label={AGENT_PICKER_COPY.menuLabel}
          onKeyDown={event => moveMenuFocus(event, menuRef.current)}
          onBlur={event => { if (!pickerRef.current?.contains(event.relatedTarget) && !menuRef.current?.contains(event.relatedTarget as Node | null)) setOpen(false) }}
        >
          <div className="cltitle" role="none">
            {scopeLabel}
            <div className="dim">{sel?.name ?? '未检测到'}</div>
          </div>
          {selectedAdvisory && (
            <div className="agent-menu-advisory" role="note">
              <b>{COMPOSER_ATTENTION_COPY.versionAdvisoryTitle}</b>
              <span>{selectedAdvisory}</span>
            </div>
          )}
          <MenuLabel>Provider</MenuLabel>
          {(agents.length === 0 || scanFailed) && <EmptyState size="menu" className="dim pad"
            title={scanFailed ? AGENT_PICKER_COPY.scanFailed : scanning ? AGENT_PICKER_COPY.scanning
              : onRescan ? AGENT_PICKER_COPY.empty : AGENT_PICKER_COPY.remoteEmpty}
            announcement={scanFailed ? 'alert' : undefined} />}
          {agents.length === 0 && onRescan && !scanning && !scanFailed && <div className="dim pad" role="none">{AGENT_PICKER_COPY.setup}</div>}
          {codeAgents.map((a) => (
            <button type="button" className="mitem"
              key={a.id}
              role="option"
              aria-selected={a.id === selectedId}
              data-agent-id={a.id}
              title={`${a.path}${a.version ? ' · ' + a.version : ''}`}
              disabled={unavailableIds?.has(a.id)}
              onClick={() => {
                onSelect(a.id)
                dismissMenu()
              }}
            >
              <MenuCheck selected={a.id === selectedId} />
              <span className="agicon"><ProviderGlyph provider={agentGlyphProvider(a.id) ?? 'claude'} /></span>
              <span className="agent-option-name">
                {legacyRegistration(a) ? PI_PICKER_COPY.legacyRotom(a.name) : a.name}
                {unavailableIds?.has(a.id) && a.id !== selectedId ? ' · 不可用' : ''}
              </span>
            </button>
          ))}
          {piAgents.length > 0 && <MenuLabel>Pi · Profiles</MenuLabel>}
          {piAgents.map((agent) => (
            <div className="agent-option-row" key={agent.id} role="none">
              <button
                type="button"
                role="option"
                className="mitem agent-option-pick"
                data-agent-id={agent.id}
                aria-selected={agent.id === selectedId}
                title={agent.path}
                disabled={unavailableIds?.has(agent.id)}
                onClick={() => {
                  onSelect(agent.id)
                  dismissMenu()
                }}
              >
                <MenuCheck selected={agent.id === selectedId} />
                <span className="agicon"><ProviderGlyph provider="pi" /></span>
                <span className="agent-option-copy">
                  <b>{piProfileName(agent)}</b>
                  <small>{PI_PICKER_COPY.detail(isDetectedPiProfile(agent.id), agent.version)}</small>
                </span>
              </button>
            </div>
          ))}
          {hasManagementActions && (
            <div className="agent-management-section" role="group" aria-label="Agent 管理">
              <MenuSeparator />
              {onAddPi && <MenuItem icon={<Icon name="plus" />} onClick={() => { dismissMenu(); onAddPi() }}>添加 Pi Agent…</MenuItem>}
              {onRescan && <MenuItem disabled={scanning} icon={<TurningIcon busy={scanning} />} onClick={() => onRescan()}>重新扫描 PATH</MenuItem>}
              {onRemovePi && registrations.map(({ id, label }) => (
                <MenuItem key={id} icon={<Icon name="x" />} title={PI_PICKER_COPY.removeTitle}
                  onClick={() => { dismissMenu(); onRemovePi(id) }}>
                  {label}
                </MenuItem>
              ))}
            </div>
          )}
        </div>
        </OverlayPortal>
      )}
    </div>
  )
}
