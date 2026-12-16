import { DelayedSkeletonRows } from './primitives/Skeleton'
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { MCP_LIVE_CHECK_CANCEL, type ProviderId } from '@shared/provider'
import type { McpStatus } from '../format'
import type { SkillMeta, McpMeta } from '../env'
import type { McpLiveStatus } from '@shared/trace'
import type { CapabilityEnvelope, McpSnapshot } from '@shared/provider'
import { TurningIcon } from './primitives/TurningIcon'
import { ModalCloseButton } from './primitives/ModalCloseButton'
import { MODAL_COPY, LOADING_COPY, CAPABILITY_EMPTY_COPY } from '../constants/copy'
import { EmptyState } from './primitives/EmptyState'
import { useDelayedFlag } from '../hooks/useDelayedFlag'
import { useFirstReadyList } from '../hooks/useFirstReadyList'
import { DelayedLoadingStatus } from './LoadingStatus'


import './archived-sessions.css'





import { ModalFrame, requestModalClose } from './ModalFrame'
import { EvidenceState, type EvidenceValue, useReadStarted, evidenceForRuntime } from './CapabilityEvidence'
import { Tabs } from './primitives/Tabs'
import { Segmented } from './primitives/Segmented'
type CapabilityView = 'skills' | 'mcp'
type CapabilitySource = 'all' | 'project' | 'user'

function CapabilitySourceTabs({
  source,
  onChange,
  label
}: {
  source: CapabilitySource
  onChange: (source: CapabilitySource) => void
  label: string
}) {
  return (
    <Segmented
      className="capability-source-tabs"
      label={label}
      value={source}
      onChange={onChange}
      options={[{ value: 'all', label: '全部' }, { value: 'project', label: '项目' }, { value: 'user', label: '用户' }]}
    />
  )
}

/** One claim per state: missing interface, failed read, or a source that really is empty. */
function CapabilityEmptyState({
  kind,
  capability,
  source,
  total,
  visible,
  unavailable,
  onRefresh,
  onViewAll
}: {
  kind: 'skills' | 'mcp'
  capability?: CapabilityEnvelope<unknown> | null
  source: CapabilitySource
  total: number
  visible: number
  unavailable: boolean
  onRefresh: () => void
  onViewAll: () => void
}): ReactNode {
  const retry = { label: LOADING_COPY.refresh, icon: 'refresh' as const, onClick: onRefresh }
  const failureTitle = kind === 'skills' ? LOADING_COPY.skillsUnavailable : LOADING_COPY.mcpUnavailable
  const label = kind === 'skills' ? 'Skill' : 'MCP'
  if (unavailable) {
    return <EmptyState size="page" announcement="alert" title={failureTitle} actions={[retry]} />
  }
  if (capability && capability.state !== 'ready') {
    if (capability.state === 'unsupported') {
      return <EmptyState size="page" title={capability.reason ?? failureTitle} description={CAPABILITY_EMPTY_COPY.unsupported[kind]} />
    }
    return <EmptyState
      size="page"
      announcement="alert"
      title={failureTitle}
      description={capability.reason ? CAPABILITY_EMPTY_COPY.reason(capability.reason) : undefined}
      actions={[retry]}
    />
  }
  const other = total - visible
  return <EmptyState
    size="page"
    picture={kind === 'skills' ? 'bulb' : 'plug'}
    title={CAPABILITY_EMPTY_COPY.source(CAPABILITY_EMPTY_COPY.sourceLabel[source], label)}
    description={other > 0
      ? CAPABILITY_EMPTY_COPY.otherSource(source === 'project' ? '用户' : '项目', other)
      : CAPABILITY_EMPTY_COPY.next[kind]}
    actions={[other > 0 ? { label: CAPABILITY_EMPTY_COPY.viewAll, onClick: onViewAll } : retry]}
  />
}

export function CapabilitiesModal({
  view,
  onViewChange,
  skills,
  skillCapability,
  skillsRefreshing = false,
  onRefreshSkills,
  mcps,
  status,
  live,
  mcpConfigRefreshing = false,
  mcpRefreshing,
  mcpCapability,
  onTestMcp,
  onReauthenticateMcp,
  onRefreshMcp,
  onCancelMcp,
  mcpProviderId,
  onClose
}: {
  view: CapabilityView
  onViewChange: (view: CapabilityView) => void
  skills: SkillMeta[]
  skillCapability?: CapabilityEnvelope<SkillMeta[]> | null
  skillsRefreshing?: boolean
  onRefreshSkills: () => void
  mcps: McpMeta[]
  status: Record<string, McpStatus>
  live: McpLiveStatus[]
  mcpConfigRefreshing?: boolean
  mcpRefreshing: boolean
  mcpCapability?: CapabilityEnvelope<McpSnapshot> | null
  onTestMcp: (targetId: string) => void
  onReauthenticateMcp?: (targetId: string) => void
  onRefreshMcp: () => void
  /** Stops a running live check where the Provider allows it (MCP_LIVE_CHECK_CANCEL). */
  onCancelMcp?: () => Promise<boolean>
  mcpProviderId?: ProviderId
  onClose: () => void
}) {
  const titleId = useId()
  const closeRef = useRef<HTMLButtonElement>(null)
  const [source, setSource] = useState<CapabilitySource>('all')
  const [expandedMcp, setExpandedMcp] = useState<string | null>(null)
  const activeCapability = view === 'skills' ? skillCapability : mcpCapability
  const loadingMcpConfig = mcpConfigRefreshing && !mcpCapability
  const loadingMcp = loadingMcpConfig || mcpRefreshing
  const [cancelState, setCancelState] = useState<'idle' | 'requested' | 'unavailable'>('idle')
  useEffect(() => { if (!mcpRefreshing) setCancelState('idle') }, [mcpRefreshing])
  const skillsReadStarted = useReadStarted(skillsRefreshing)
  const mcpReadStarted = useReadStarted(mcpConfigRefreshing)
  const skillsUnavailable = skillCapability === null && !skillsRefreshing && skillsReadStarted
  const mcpUnavailable = mcpCapability === null && !loadingMcp && mcpReadStarted
  const showMcpLoading = useDelayedFlag(loadingMcp)
  const authenticationInProgress = Object.values(status).some((item) => item.authenticating)
  const liveByName = new Map(live.map((item) => [item.name, item]))
  const visibleSkills = source === 'all' ? skills : skills.filter((skill) => skill.scope === source)
  const visibleMcps = source === 'all'
    ? mcps
    : mcps.filter((mcp) => (mcp.scope === 'user' ? 'user' : 'project') === source)
  const capabilityMotion = useFirstReadyList((view === 'skills' ? visibleSkills : visibleMcps).length > 0)

  const chooseView = (nextView: CapabilityView): void => {
    setSource('all')
    setExpandedMcp(null)
    onViewChange(nextView)
  }

  return (
    <ModalFrame
      labelledBy={titleId}
      initialFocusRef={closeRef}
      className={`capabilities-modal capabilities-modal--${view}`}
      onClose={onClose}
    >
      <div className="capabilities-head">
        <h2 id={titleId} className="inventory-sr-only">Capabilities</h2>
        <Tabs
          className="capability-kind-tabs"
          label="能力类型"
          value={view}
          onChange={chooseView}
          items={[{ value: 'skills', label: 'Skills' }, { value: 'mcp', label: 'MCP' }]}
        />
        <span className="capabilities-head__spacer" />
        {view === 'mcp' && (
          <button
            className="capabilities-refresh"
            type="button"
            onClick={onRefreshMcp}
            disabled={loadingMcp || authenticationInProgress}
            aria-label="刷新 MCP 运行状态"
          >
            <TurningIcon busy={mcpRefreshing} />
            <span>{showMcpLoading && mcpRefreshing ? LOADING_COPY.detecting : LOADING_COPY.refresh}</span>
          </button>
        )}
        {/* Offered only for a Provider whose check runs in a process it owns; for the
            others a cancel would only stop waiting while the check went on. */}
        {view === 'mcp' && mcpRefreshing && onCancelMcp && mcpProviderId && MCP_LIVE_CHECK_CANCEL[mcpProviderId]?.cancellable && (
          <button
            className="capabilities-refresh capabilities-cancel"
            type="button"
            aria-busy={cancelState === 'requested'}
            aria-disabled={cancelState !== 'idle'}
            onClick={() => {
              if (cancelState !== 'idle') return
              setCancelState('requested')
              void onCancelMcp().then((accepted) => { if (!accepted) setCancelState('unavailable') }, () => setCancelState('unavailable'))
            }}
          >
            <span>{cancelState === 'requested' ? LOADING_COPY.cancellingMcp : cancelState === 'unavailable' ? LOADING_COPY.cancelMcpUnavailable : LOADING_COPY.cancelMcp}</span>
          </button>
        )}
        <ModalCloseButton ref={closeRef} className="capabilities-close" onClick={() => requestModalClose()} aria-label={MODAL_COPY.closeCapabilities} />
      </div>

      <div className="capabilities-source-bar">
        <CapabilitySourceTabs
          source={source}
          onChange={(nextSource) => {
            setSource(nextSource)
            setExpandedMcp(null)
          }}
          label={view === 'skills' ? 'Skill 来源' : 'MCP 来源'}
        />
      </div>

      {activeCapability && activeCapability.state !== 'ready' && (view === 'skills' ? visibleSkills : visibleMcps).length > 0 && (
        <div className="inventory-capability-note" role={activeCapability.state === 'unknown' ? 'alert' : 'status'}>
          {activeCapability.reason ?? activeCapability.state}
        </div>
      )}

      {view === 'skills' ? (
        <div className={`capabilities-body capabilities-skills ${capabilityMotion.className}`} role="tabpanel" aria-busy={skillsRefreshing}>
          {visibleSkills.length > 0 ? visibleSkills.map((skill, index) => (
            <article className="capability-skill motion-stagger-item" style={capabilityMotion.itemStyle(index)} key={skill.scope + ':' + skill.name}>
              <strong>{skill.name}</strong>
              <p title={skill.description}>{skill.description}</p>
            </article>
          )) : !skillsUnavailable && (skillsRefreshing || skillCapability === null) && skills.length === 0 ? (
            <DelayedSkeletonRows loading={skillsRefreshing} rows={6} meta rowHeight={56} label={LOADING_COPY.skills} />
          ) : (
            <CapabilityEmptyState
              kind="skills"
              capability={skillCapability}
              source={source}
              total={skills.length}
              visible={visibleSkills.length}
              unavailable={skillsUnavailable}
              onRefresh={onRefreshSkills}
              onViewAll={() => setSource('all')}
            />
          )}
        </div>
      ) : (
        <div className={`capabilities-body capability-mcp-list ${capabilityMotion.className}`} role="tabpanel" aria-busy={loadingMcp}>
          {visibleMcps.length > 0 ? visibleMcps.map((mcp, index) => {
            const targetId = mcp.targetId ?? mcp.name
            const runtime = liveByName.get(mcp.name)
            const currentStatus = status[targetId]
            const runtimeValue: EvidenceValue = !mcp.enabled
              ? { state: 'disabled', label: '已关闭', detail: '配置文件中的当前值' }
              : evidenceForRuntime(runtime, mcpCapability)
            const toolNames = runtime?.toolNames ?? currentStatus?.toolNames
            const canLoadTools = mcp.enabled && runtime?.status === 'connected' && mcpCapability?.mode === 'manage'
            const expandable = Boolean(mcp.enabled && runtime?.status === 'connected' && (toolNames?.length || canLoadTools))
            const open = expandedMcp === targetId
            const canAuthenticate = Boolean(onReauthenticateMcp && mcpCapability?.data?.operations?.authenticate.includes(targetId))
            const needsAuth = runtime?.status === 'needs-auth'
            const authLabel = currentStatus?.authenticating
              ? '认证中…'
              : currentStatus?.authOk === false
                ? '认证失败，重试'
                : currentStatus?.authOk && currentStatus.authError
                  ? '认证待确认'
                  : '需要认证'

            const toggleTools = (): void => {
              const nextOpen = !open
              setExpandedMcp(nextOpen ? targetId : null)
              if (nextOpen && !toolNames?.length && canLoadTools && !currentStatus?.testing) onTestMcp(targetId)
            }

            return (
              <article className={`capability-mcp-row capability-mcp-row--${runtimeValue.state} motion-stagger-item`} style={capabilityMotion.itemStyle(index)} key={mcp.scope + ':' + targetId}>
                <div className="capability-mcp-row__summary">
                  <div className="capability-mcp-server">
                    <div className="capability-mcp-server__name">
                      {expandable ? (
                        <button type="button" className="capability-mcp-toggle" aria-expanded={open} onClick={toggleTools}>
                          <span aria-hidden="true">{open ? '⌄' : '›'}</span>
                          <strong>{mcp.name}</strong>
                        </button>
                      ) : (
                        <strong className="capability-mcp-static">{mcp.name}</strong>
                      )}
                      <span>{mcp.transport}</span>
                    </div>
                    <code title={mcp.detail}>{mcp.detail}</code>
                  </div>
                  <div className="capability-mcp-runtime">
                    {needsAuth && canAuthenticate ? (
                      <button
                        type="button"
                        className={`capability-auth capability-auth--${currentStatus?.authOk === false ? 'failed' : 'required'}`}
                        onClick={() => onReauthenticateMcp?.(targetId)}
                        disabled={authenticationInProgress}
                        title={currentStatus?.authError ?? runtimeValue.detail}
                      >
                        {currentStatus?.authenticating && <span className="spinner" />}
                        {!currentStatus?.authenticating && <i aria-hidden="true" />}
                        {authLabel}
                      </button>
                    ) : (
                      <EvidenceState value={runtimeValue} />
                    )}
                  </div>
                </div>
                {expandable && (
                  <div className={`capability-tools ${open ? 'open' : ''}`}>
                    <div className="capability-tools__inner">
                      {currentStatus?.testing ? (
                        <DelayedLoadingStatus loading title={LOADING_COPY.tools} className="capability-tools__message" />
                      ) : toolNames?.length ? (
                        <div className="capability-tools__list">{toolNames.map((tool) => <code key={tool}>{tool}</code>)}</div>
                      ) : currentStatus?.ok === false ? (
                        <span className="capability-tools__message capability-tools__message--error">工具明细读取失败 · {currentStatus.error}</span>
                      ) : (
                        <span className="capability-tools__message">Provider 未返回工具名称明细</span>
                      )}
                    </div>
                  </div>
                )}
              </article>
            )
          }) : !mcpUnavailable && (loadingMcpConfig || mcpCapability === null) ? (
            <DelayedSkeletonRows loading={loadingMcp} rows={4} meta rowHeight={64} label={LOADING_COPY.mcp} />
          ) : (
            <CapabilityEmptyState
              kind="mcp"
              capability={mcpCapability}
              source={source}
              total={mcps.length}
              visible={visibleMcps.length}
              unavailable={mcpUnavailable}
              onRefresh={onRefreshMcp}
              onViewAll={() => setSource('all')}
            />
          )}
        </div>
      )}
    </ModalFrame>
  )
}
