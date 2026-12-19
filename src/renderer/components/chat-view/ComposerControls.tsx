import { useEffect, useId, useRef } from 'react'
import type { RefObject } from 'react'
import type { AgentPermissionMode } from '@shared/runtime'
import type { ChatViewProps } from './types'
import { CliPicker } from '../CliPicker'
import { ModelEffortPicker, RunControlSelect } from '../Pickers'
import { Icon } from '../primitives/Icon'
import { Menu, MenuItem } from '../primitives/Menu'
import { LOADING_COPY } from '../../constants/copy'
import type { ModelPickerOption } from '../model-picker-options'
import type { RunControlSelectOption } from '../picker-state'
import { slashCommandInsertion } from './composer-utils'

type ComposerControlsProps = Pick<ChatViewProps,
  'agents'
  | 'selectedAgentId'
  | 'onSelectAgent'
  | 'onOpenRunControls'
  | 'onAddPiAgent'
  | 'onRemovePiAgent'
  | 'onRescan'
  | 'agentsScanning'
  | 'agentsScanFailed'
  | 'unavailableAgentIds'
  | 'agentScopeLabel'
  | 'agentLocked'
  | 'runControls'
  | 'onRunModel'
  | 'onRunEffort'
  | 'onPermissionMode'
  | 'onInput'
  | 'onPasteImages'
  | 'onPasteClipboardImage'
> & {
  composerMenu: 'workdir' | 'agent' | 'modelEffort' | 'plus' | null
  setComposerMenu: (menu: 'workdir' | 'agent' | 'modelEffort' | 'plus' | null) => void
  modelValue: string
  modelOptions: ModelPickerOption[]
  effortOptions: RunControlSelectOption[]
  permissionOptions: RunControlSelectOption[]
  loading: boolean
  composerStatus: string | null
  submitting: boolean
  sessionLoading: boolean
  input: string
  draftAttachments: ChatViewProps['draftAttachments']
  sendBlockedReason: string | null
  sendActionLabel: string
  queueing: boolean
  resetPromptHistory: () => void
  onSend: () => void
  runControlCatalog: ChatViewProps['runControlCatalog']
  compactPermission?: boolean
  busy?: boolean
  stopSettled?: boolean
  stopRequesting?: boolean
  onStop?: () => void
  textareaRef?: RefObject<HTMLTextAreaElement>
}

export function ComposerControls({
  agents,
  selectedAgentId,
  onSelectAgent,
  onOpenRunControls,
  onAddPiAgent,
  onRemovePiAgent,
  onRescan,
  agentsScanning,
  agentsScanFailed,
  unavailableAgentIds,
  agentScopeLabel,
  agentLocked,
  runControls,
  onRunModel,
  onRunEffort,
  onPermissionMode,
  onInput,
  onPasteImages,
  onPasteClipboardImage,
  composerMenu,
  setComposerMenu,
  modelValue,
  modelOptions,
  effortOptions,
  permissionOptions,
  loading,
  composerStatus,
  submitting,
  sessionLoading,
  input,
  draftAttachments,
  sendBlockedReason,
  sendActionLabel,
  queueing,
  resetPromptHistory,
  onSend,
  runControlCatalog,
  compactPermission = false,
  busy = false,
  stopSettled = false,
  stopRequesting = false,
  onStop,
  textareaRef
}: ComposerControlsProps) {
  const hasDraft = Boolean(input.trim() || draftAttachments.length > 0)
  const showStopAction = Boolean(busy && !hasDraft && compactPermission && onStop)
  const plusOpen = composerMenu === 'plus'
  const plusRef = useRef<HTMLDivElement>(null)
  const plusTriggerRef = useRef<HTMLButtonElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const plusMenuId = useId()
  const slashInsertion = slashCommandInsertion(input)

  useEffect(() => {
    if (!plusOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      if (!(event.target instanceof Node) || plusRef.current?.contains(event.target)) return
      setComposerMenu(null)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      setComposerMenu(null)
      plusTriggerRef.current?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [plusOpen, setComposerMenu])

  return (
    <div className="composer-bottom" data-compact-permission={compactPermission ? 'true' : undefined}>
      <div className="composer-plus-wrap" ref={plusRef}>
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="composer-file-input"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(event) => {
            const files = Array.from(event.currentTarget.files ?? [])
            if (files.length > 0) onPasteImages(files)
            event.currentTarget.value = ''
          }}
        />
        <button
          ref={plusTriggerRef}
          type="button"
          className="composer-plus-trigger"
          aria-label="添加附件或命令"
          aria-expanded={plusOpen}
          aria-controls={plusMenuId}
          aria-haspopup="menu"
          title="添加图片或插入 / 命令"
          disabled={submitting || sessionLoading}
          onClick={() => setComposerMenu(plusOpen ? null : 'plus')}
        >
          <Icon name="plus" />
        </button>
        {plusOpen && (
          <Menu id={plusMenuId} className="composer-plus-menu" label="添加附件或命令">
            <MenuItem
              icon={<Icon name="image" />}
              onClick={() => {
                setComposerMenu(null)
                fileInputRef.current?.click()
              }}
            >
              选择图片…
            </MenuItem>
            <MenuItem
              icon={<Icon name="copy" />}
              onClick={() => {
                setComposerMenu(null)
                onPasteClipboardImage()
              }}
            >
              粘贴剪贴板图片
            </MenuItem>
            <MenuItem
              icon={<Icon name="terminal" />}
              disabled={slashInsertion === null}
              title={slashInsertion === null ? '先清空当前输入，再插入 / 命令' : undefined}
              onClick={() => {
                if (slashInsertion === null) return
                setComposerMenu(null)
                resetPromptHistory()
                onInput(slashInsertion)
                requestAnimationFrame(() => {
                  const node = textareaRef?.current
                  if (!node) return
                  node.focus()
                  node.setSelectionRange(node.value.length, node.value.length)
                })
              }}
            >
              插入 / 命令
            </MenuItem>
          </Menu>
        )}
      </div>
      <div className="composer-controls" role="group" aria-label="权限配置">
        <RunControlSelect
          ariaLabel="权限"
          prefix="权限"
          value={runControls.permissionMode}
          options={permissionOptions}
          tone={runControls.permissionMode === 'full_access' ? 'danger' : undefined}
          onChange={(value) => onPermissionMode(value as AgentPermissionMode)}
          onOpenChange={(open) => { if (open) onOpenRunControls?.('permission') }}
        />
      </div>
      <div className="spacer" />
      <div className="composer-action-controls" role="group" aria-label="Agent、Model 与 Effort">
        <CliPicker
          agents={agents}
          selectedId={selectedAgentId}
          onSelect={onSelectAgent}
          onAddPi={onAddPiAgent}
          onRemovePi={onRemovePiAgent}
          onRescan={onRescan}
          scanning={agentsScanning}
          scanFailed={agentsScanFailed}
          unavailableIds={unavailableAgentIds}
          scopeLabel={agentScopeLabel}
          disabled={agentLocked}
          open={composerMenu === 'agent'}
          onOpenChange={(open) => {
            setComposerMenu(open ? 'agent' : null)
            if (open) onOpenRunControls?.('agent')
          }}
        />
        <ModelEffortPicker
          modelValue={modelValue}
          modelOptions={modelOptions}
          effortValue={runControls.effort ?? ''}
          effortOptions={effortOptions}
          loading={loading}
          open={composerMenu === 'modelEffort'}
          onOpenChange={(open) => {
            setComposerMenu(open ? 'modelEffort' : null)
            if (open) onOpenRunControls?.('modelEffort')
          }}
          onModelChange={(value) => {
            const option = runControlCatalog.models.find(
              (candidate) => JSON.stringify([candidate.model.providerId ?? null, candidate.model.id]) === value
            )
            onRunModel(option?.model)
          }}
          onEffortChange={(value) => onRunEffort(value || undefined)}
        />
      </div>
      <button
        type="button"
        className={`send${showStopAction ? ' is-stop' : ''}`}
        onClick={() => {
          if (showStopAction) {
            onStop?.()
            return
          }
          resetPromptHistory()
          onSend()
        }}
        disabled={showStopAction ? stopSettled : (submitting || sessionLoading || !!sendBlockedReason || !hasDraft)}
        aria-busy={showStopAction ? stopRequesting : submitting}
        aria-label={showStopAction ? '停止本轮' : sendActionLabel}
        aria-describedby={!showStopAction && composerStatus ? 'composer-status' : undefined}
        title={showStopAction ? '停止本轮' : (composerStatus ?? (sessionLoading ? LOADING_COPY.sendWaitsForHistory : sendActionLabel))}
      >
        <Icon name={showStopAction ? 'square' : 'arrowUp'} />
        <span className="send-label">{showStopAction ? '停止本轮' : submitting ? '启动中' : queueing ? '加入队列' : '发送'}</span>
      </button>
    </div>
  )
}
