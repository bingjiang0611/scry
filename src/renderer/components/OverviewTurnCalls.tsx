import { EmptyState } from './primitives/EmptyState'
import { memo, useCallback, useEffect, useRef, useState, type MouseEvent } from 'react'
import type { TraceEvent, TurnDiffSnapshot } from '@shared/trace'
import type { FileRow } from '../format'
import { basename, fileBadge } from '../format'
import { displayDiffPath } from '../turn-diff'
import { OVERVIEW_SESSION_COPY } from '../constants/copy'
import { TurnToolErrorDetails } from './OverviewToolErrors'
import { HooksSummary } from './ChatTurn'
import { Icon } from './primitives/Icon'
import { TurnTimingDetails } from './TurnTimingDetails'
import {
  InterventionDetails,
  diffChangeBadge,
  fileOperationText,
  renderTurnCallDetail,
  renderTurnDetailToggle,
  turnFileCount,
  type TurnCallRow
} from './overview-turn-calls'

export function TurnFileFootprint({
  files,
  turnDiff,
  preview = false
}: {
  files: FileRow[]
  turnDiff?: TurnDiffSnapshot
  preview?: boolean
}) {
  const hasDiff = turnDiff?.status === 'captured'
  const diffFiles = hasDiff ? turnDiff.files : []
  const count = hasDiff ? diffFiles.length : files.length
  return (
    <section
      className="turn-file-footprint"
      aria-label="本轮文件足迹"
      title={hasDiff
        ? '文件集合与行数来自 Git 净改动；匹配到结构化工具证据时显示 W/E，否则显示 Git 的 A/M/D。只有 Git 快照不可用时才降级到工具足迹'
        : 'R/W/E 来自本轮结构化文件工具；~R 来自本轮 cat、sed、rg 等只读 Bash 命令推断，其他间接文件访问仍可能未统计'}
    >
      <div className="turn-file-heading">
        <span><Icon name="file" /> {hasDiff ? `本轮改动（Git 证据${preview ? ' · 运行中预览' : ''}）` : '本轮文件足迹（工具证据）'}</span>
        <span>{count} files</span>
      </div>
      {hasDiff ? (
        <div className="turn-file-list">
          {diffFiles.map((file) => {
            const badge = diffChangeBadge(file, files)
            return (
              <div className="turn-file-row" key={file.path} title={file.path}>
                <span className={`fbadge ${badge.tone}`} title={badge.title} aria-label={badge.title}>{badge.label}</span>
                <span className="fname">{displayDiffPath(file.path, turnDiff?.repoRoot)}</span>
                <span className="fops">{file.binary ? 'binary' : `+${file.added} −${file.deleted}`}</span>
              </div>
            )
          })}
        </div>
      ) : files.length === 0 ? (
        <EmptyState size="row" className="turn-file-empty" title={OVERVIEW_SESSION_COPY.noFileEvidence} />
      ) : (
        <div className="turn-file-list">
          {files.map((file) => (
            <div className="turn-file-row" key={file.path} title={file.path}>
              <span className={`fbadge ${fileBadge(file).toLowerCase()}`}>{fileBadge(file)}</span>
              <span className="fname">{basename(file.path)}</span>
              <span className="fops">{fileOperationText(file)}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

interface TurnActions {
  expanded: Set<string>
  onToggle: (key: string, event: MouseEvent<HTMLButtonElement>) => void
  selected: TraceEvent | null
  onSelect: (ev: TraceEvent) => void
  onOpenTurn?: (runId: string, ev?: TraceEvent | null, target?: 'turn' | 'event') => void
  remote: boolean
}

const EAGER_TURNS = 8

export function OverviewTurnCalls({ rows, deferred, ...actions }: TurnActions & { rows: TurnCallRow[]; deferred: boolean }) {
  const list = useRef<HTMLDivElement>(null)
  const [shown, setShown] = useState<Set<string>>(() => new Set())
  const reveal = useCallback((ids: string[]) => {
    setShown((prev) => new Set([...prev, ...ids]))
  }, [])

  // Keep every jump target in the tab order. Mount its controls once, ahead of scrolling or on focus.
  useEffect(() => {
    const element = list.current
    if (!deferred || !element) return
    const scroller = element.closest('.ov-scroll')
    const observer = new IntersectionObserver((entries) => {
      const incoming: string[] = []
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        observer.unobserve(entry.target)
        const id = entry.target.getAttribute('data-pending-turn')
        if (id !== null) incoming.push(id)
      }
      if (incoming.length) reveal(incoming)
    }, {
      root: scroller && scroller.scrollHeight > scroller.clientHeight ? scroller : null,
      rootMargin: '600px 0px'
    })
    for (const row of element.querySelectorAll('[data-pending-turn]')) observer.observe(row)

    // A narrower panel wraps the controls into more rows. Measure the body without expanded details.
    const sample = element.querySelector('.turn-call-main')
    const size = new ResizeObserver(([entry]) => {
      if (entry.contentRect.height > 0) element.style.setProperty('--turn-body-height', `${entry.contentRect.height}px`)
    })
    if (sample) size.observe(sample)
    return () => {
      size.disconnect()
      observer.disconnect()
    }
  }, [deferred, rows, reveal, actions.selected?.runId])

  return (
    <div className="panel-section turn-calls-section">
      <h4>
        每轮调用
        <span className="more">{OVERVIEW_SESSION_COPY.turnCount(rows.length)}</span>
      </h4>
      <div className="turn-call-list" ref={list}>
        {rows.map((row, index) => (
          <TurnCallCard key={row.runId} row={row} {...actions} reveal={reveal}
            ready={!deferred || index < EAGER_TURNS || row.runId === actions.selected?.runId || row.errors.length > 0 || shown.has(row.runId)}
          />
        ))}
      </div>
    </div>
  )
}

const TurnCallCard = memo(function TurnCallCard({
  row, ready, reveal, expanded, onToggle, selected, onSelect, onOpenTurn, remote
}: TurnActions & { row: TurnCallRow; ready: boolean; reveal: (ids: string[]) => void }) {
  const action = (): void => {
    if (onOpenTurn) {
      onOpenTurn(row.runId, row.firstEvent ?? row.result)
      return
    }
    if (row.firstEvent) onSelect(row.firstEvent)
  }
  const label = `跳到第 ${row.turnNo} 轮，对话中共 ${row.total} 次工具/Skill/MCP/子 Agent 调用`
  const isSelectedTurn = selected?.runId === row.runId
  const jump = (
    <button
      type="button"
      className="turn-id turn-call-open"
      onClick={action}
      title={label}
      aria-label={label}
      aria-current={isSelectedTurn ? 'true' : undefined}
    >
      T{String(row.turnNo).padStart(2, '0')}
    </button>
  )
  const attrs = {
    className: `turn-call-row ${isSelectedTurn ? 'is-selected' : ''}`,
    title: row.userText || label
  }
  if (!ready) {
    return (
      <div {...attrs} data-pending-turn={row.runId}
        onFocus={() => reveal([row.runId])}>
        {jump}
      </div>
    )
  }
  const details = row.details()
  const mcpKey = `${row.runId}:mcp`
  const skillKey = `${row.runId}:skill`
  const hooksKey = `${row.runId}:hooks`
  const fileKey = `${row.runId}:file`
  const timingKey = `${row.runId}:timing`
  const interventionKey = `${row.runId}:intervention`
  const mcpCount = row.groups.mcp.reduce((sum, item) => sum + item.count, 0)
  const skillCount = row.groups.skill.reduce((sum, item) => sum + item.count, 0)
  const agentCount = row.groups.agent.reduce((sum, item) => sum + item.count, 0)
  const hooksCount = details.hooks.logicalRuns
  const timingAvailable = Boolean(
    details.timing.turnWall != null || details.timing.providerTiming?.totalMs != null || details.timing.providerTiming?.apiMs != null ||
    details.timing.apiMs != null || details.timing.totalCalls > 0
  )
  const mcpExpanded = mcpCount > 0 && expanded.has(mcpKey)
  const skillExpanded = skillCount > 0 && expanded.has(skillKey)
  const hooksExpanded = hooksCount > 0 && expanded.has(hooksKey)
  const fileExpanded = details.files.length > 0 && expanded.has(fileKey)
  const timingExpanded = timingAvailable && expanded.has(timingKey)
  const interventionExpanded = details.interventions.length > 0 && expanded.has(interventionKey)
  const timingToggleLabel = `${timingExpanded ? '收起' : '展开'}第 ${row.turnNo} 轮耗时明细`
  return (
    <div {...attrs}>
      {jump}
      <div className="turn-call-main">
        {row.userText && (
          <div className="turn-call-head">
            <span className="turn-call-preview">{row.userText}</span>
          </div>
        )}
        <div className="turn-call-groups">
          {row.errors.length > 0 && (
            <span className="turn-call-group error" title={`本轮 ${row.errors.length} 处工具报错，详情见下方`}>
              <span className="turn-call-kind">报错</span>
              <span className="turn-call-count">{row.errors.length}</span>
            </span>
          )}
          {timingAvailable && (
            <button
              type="button"
              className="turn-call-group turn-call-toggle timing"
              title={timingExpanded ? '收起耗时明细' : '查看耗时来源与统计范围'}
              aria-label={timingToggleLabel}
              aria-expanded={timingExpanded}
              aria-controls={`turn-timing-${row.turnNo}`}
              onClick={(event) => onToggle(timingKey, event)}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <span className="turn-call-kind">耗时</span>
              <span className="turn-call-count">2 项</span>
              <span className="turn-call-toggle-icon">
                <Icon name={timingExpanded ? 'chevronDown' : 'chevronRight'} />
              </span>
            </button>
          )}
          {renderTurnDetailToggle({
            kind: 'intervention', count: details.interventions.length, expanded: interventionExpanded,
            controls: `turn-interventions-${row.turnNo}`,
            onToggle: (event) => onToggle(interventionKey, event)
          })}
          {renderTurnDetailToggle({
            kind: 'mcp', count: mcpCount, expanded: mcpExpanded,
            controls: `turn-mcp-${row.turnNo}`,
            onToggle: (event) => onToggle(mcpKey, event)
          })}
          {renderTurnDetailToggle({
            kind: 'skill', count: skillCount, expanded: skillExpanded,
            controls: `turn-skill-${row.turnNo}`,
            onToggle: (event) => onToggle(skillKey, event)
          })}
          <span
            className={`turn-call-group agent${agentCount === 0 ? ' empty' : ''}`}
            title={`本轮子 Agent 调用 ${agentCount} 次`}
          >
            <span className="turn-call-kind">子Agent</span>
            <span className="turn-call-count">{agentCount}</span>
          </span>
          {renderTurnDetailToggle({
            kind: 'hooks', count: hooksCount, expanded: hooksExpanded,
            controls: `turn-hooks-${row.turnNo}`,
            onToggle: (event) => onToggle(hooksKey, event)
          })}
          {renderTurnDetailToggle({
            kind: 'file', count: turnFileCount(details), expanded: fileExpanded,
            controls: `turn-files-${row.turnNo}`,
            onToggle: (event) => onToggle(fileKey, event)
          })}
        </div>
      </div>
      {(row.errors.length > 0 || timingExpanded || interventionExpanded || mcpExpanded || skillExpanded || hooksExpanded || fileExpanded) && (
        <div className="turn-call-detail-slot">
          {row.errors.length > 0 && (
            <TurnToolErrorDetails
              errors={row.errors}
              remote={remote}
              onOpen={(error) => {
                if (onOpenTurn) onOpenTurn(row.runId, error.event, 'event')
                else onSelect(error.event)
              }}
            />
          )}
          {timingExpanded && (
            <div id={`turn-timing-${row.turnNo}`}>
              <TurnTimingDetails timing={details.timing} />
            </div>
          )}
          {interventionExpanded && (
            <div id={`turn-interventions-${row.turnNo}`}>
              <InterventionDetails interventions={details.interventions} />
            </div>
          )}
          {mcpExpanded && (
            <div id={`turn-mcp-${row.turnNo}`}>{renderTurnCallDetail('mcp', row.groups.mcp)}</div>
          )}
          {skillExpanded && (
            <div id={`turn-skill-${row.turnNo}`}>{renderTurnCallDetail('skill', row.groups.skill)}</div>
          )}
          {hooksExpanded && (
            <div id={`turn-hooks-${row.turnNo}`}><HooksSummary summary={details.hooks} title="Hooks 明细" defaultExpanded /></div>
          )}
          {fileExpanded && (
            <div id={`turn-files-${row.turnNo}`}>
              <TurnFileFootprint
                files={details.files}
                preview={details.turnDiffPreview}
                {...(details.turnDiff ? { turnDiff: details.turnDiff } : {})}
              />
            </div>
          )}
        </div>
      )}
    </div>
  )
})
