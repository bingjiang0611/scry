import { isProviderId, PROVIDER_LABELS } from '@shared/provider'

export const SHORT_PROVIDER_LABELS = { ...PROVIDER_LABELS, claude: 'Claude' } as const

export function uiProviderLabel(providerId: string): string {
  return isProviderId(providerId) ? PROVIDER_LABELS[providerId] : providerId
}
