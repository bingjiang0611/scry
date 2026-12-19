import { useState } from 'react'
import { Icon } from '../primitives/Icon'
import { Button } from '../primitives/Button'
import { COMPOSER_ATTENTION_COPY } from '../../constants/composer-attention-copy'
import type { ComposerAttentionItem } from './composer-attention'

export function ComposerAttention({
  items,
  statusId
}: {
  items: readonly ComposerAttentionItem[]
  statusId?: string
}) {
  const [expandedSecondary, setExpandedSecondary] = useState(false)
  const [toggledDetails, setToggledDetails] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  if (items.length === 0) return null

  const primaryItems: ComposerAttentionItem[] = []
  const overflowItems: ComposerAttentionItem[] = []
  for (const item of items) {
    if (primaryItems.length === 0 || item.highRisk) {
      primaryItems.push(item)
    } else {
      overflowItems.push(item)
    }
  }

  const containerTone = primaryItems.some((item) => item.tone === 'bad')
    ? 'bad'
    : primaryItems.some((item) => item.tone === 'warn')
      ? 'warn'
      : 'info'

  const toggleDetail = (key: string, current: boolean): void => {
    setToggledDetails((prev) => {
      const next = new Map(prev)
      next.set(key, !current)
      return next
    })
  }

  const renderItem = (item: ComposerAttentionItem) => {
    const hasDisclosure = Boolean(item.detailNote || (item.secondaryActions && item.secondaryActions.length > 0))
    const detailOpen = toggledDetails.get(item.key) ?? Boolean(item.defaultExpanded)
    const iconName = item.tone === 'bad' ? 'alert' : 'info'
    const rowId = item.describesComposer ? statusId : undefined
    return (
      <div
        key={item.key}
        id={rowId}
        className={`composer-attention-item${item.className ? ` ${item.className}` : ''}`}
        data-tone={item.tone}
        role={item.role}
        {...item.dataAttributes}
      >
        <div className="composer-attention-row">
          <Icon name={iconName} className="composer-attention-icon" />
          <div className="composer-attention-copy">
            <b>{item.title}</b>
            {item.detail && <span className="composer-attention-sub">{item.detail}</span>}
          </div>
          {(item.action || hasDisclosure) && (
            <div className="composer-attention-actions">
              {item.action && (
                <Button
                  size="sm"
                  variant={item.action.primary ? 'primary' : 'secondary'}
                  className={item.action.className}
                  onClick={item.action.onClick}
                  disabled={item.action.disabled}
                  aria-label={item.action.ariaLabel}
                  {...item.action.dataAttributes}
                >
                  {item.action.label}
                </Button>
              )}
              {hasDisclosure && (
                <button
                  type="button"
                  className="composer-attention-disclosure"
                  aria-expanded={detailOpen}
                  onClick={() => toggleDetail(item.key, detailOpen)}
                >
                  {detailOpen ? COMPOSER_ATTENTION_COPY.collapse : COMPOSER_ATTENTION_COPY.more}
                  <Icon name={detailOpen ? 'chevronUp' : 'chevronDown'} />
                </button>
              )}
            </div>
          )}
        </div>
        {hasDisclosure && detailOpen && (
          <div className="composer-attention-detail">
            {item.detailNote && <p className="composer-attention-detail-note">{item.detailNote}</p>}
            {item.secondaryActions && item.secondaryActions.length > 0 && (
              <div className="composer-attention-detail-actions">
                {item.secondaryActions.map((secondary) => (
                  <Button
                    key={secondary.label}
                    size="sm"
                    variant={secondary.primary ? 'primary' : 'secondary'}
                    className={secondary.className}
                    onClick={secondary.onClick}
                    disabled={secondary.disabled}
                    aria-label={secondary.ariaLabel}
                    {...secondary.dataAttributes}
                  >
                    {secondary.label}
                  </Button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    )
  }

  return (
    <div className="composer-attention" data-tone={containerTone}>
      {primaryItems.map(renderItem)}
      {overflowItems.length > 0 && (
        <>
          <div className="composer-attention-more">
            <span>{COMPOSER_ATTENTION_COPY.moreItems(overflowItems.length)}</span>
            <button
              type="button"
              className="composer-attention-more-btn"
              aria-expanded={expandedSecondary}
              onClick={() => setExpandedSecondary((open) => !open)}
            >
              {expandedSecondary ? COMPOSER_ATTENTION_COPY.collapse : COMPOSER_ATTENTION_COPY.expandMore}
            </button>
          </div>
          {expandedSecondary && overflowItems.map(renderItem)}
        </>
      )}
    </div>
  )
}
