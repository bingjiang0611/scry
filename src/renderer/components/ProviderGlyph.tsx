import { isProviderId, type ProviderId } from '@shared/provider'
import { PROVIDER_BRAND_MARKS } from '../provider-brand-marks'

/**
 * Provider 品牌标志。图形是真实品牌标（颜色由 CSS 的 --glyph-color 决定），
 * 不做单色 mask：同一形状在会话行、欢迎页、选择器与分析面板里保持一致。
 */
const FALLBACK_MARK = { fillRule: 'evenodd' as const, paths: ['M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zm0 2.4a5.6 5.6 0 1 1 0 11.2 5.6 5.6 0 0 1 0-11.2z'] }

export function ProviderGlyph({
  provider,
  label,
  className,
  title
}: {
  provider: ProviderId
  label?: string
  className?: string
  title?: string
}) {
  // Unknown Provider ids render a neutral mark instead of breaking a row.
  const mark = isProviderId(provider) ? PROVIDER_BRAND_MARKS[provider] : FALLBACK_MARK
  return (
    <span
      className={['provider-glyph', className].filter(Boolean).join(' ')}
      data-provider={provider}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      title={title ?? label}
    >
      <svg viewBox="0 0 24 24" focusable="false">
        {mark.paths.map((d) => (
          <path key={d} d={d} fillRule={mark.fillRule} clipRule={mark.fillRule} />
        ))}
      </svg>
    </span>
  )
}
