/**
 * C4: a native session the Provider cannot continue. The code is the contract, the prose is not:
 * the text after it is whatever the CLI printed, and classification, receipts and the fallback
 * decision read the code so that a different wording of the same failure cannot change the outcome.
 */
export const PROVIDER_RESUME_FAILURE = 'provider_resume_unavailable'

export class ProviderResumeFailure extends Error {
  readonly code = PROVIDER_RESUME_FAILURE

  constructor(detail: string) {
    const text = detail.trim()
    super(text ? `${PROVIDER_RESUME_FAILURE}: ${text}` : PROVIDER_RESUME_FAILURE)
    this.name = 'ProviderResumeFailure'
  }
}

import type { ProviderId } from '../../shared/provider'
import { classifyError } from '../error-classify'

/** Reads the fixed code, never the Provider's wording. */
export function hasProviderResumeFailureCode(message: string | undefined): boolean {
  return (message ?? '').trim().toLowerCase().startsWith(PROVIDER_RESUME_FAILURE)
}

/**
 * The Provider boundary is where the words are known, so it translates its own failure into the code.
 * Everything downstream reads the code, so rewording a message cannot change what the host does.
 */
export function resumeFailureFrom(providerId: ProviderId, error: unknown): unknown {
  if (error instanceof ProviderResumeFailure) return error
  const detail = error instanceof Error ? error.message : String(error)
  return classifyError(detail, providerId).category === 'resume' ? new ProviderResumeFailure(detail) : error
}

/**
 * C4: a resumed turn that failed before delivering input reports the fixed code, so every Provider
 * decides the same way and rewording a CLI message cannot change that decision. The category comes
 * from `classifyError`, the single boundary that reads Provider wording.
 */
export function withResumeFailureCode(providerId: ProviderId, text: string): string {
  if (hasProviderResumeFailureCode(text)) return text
  return classifyError(text, providerId).category === 'resume'
    ? `${PROVIDER_RESUME_FAILURE}: ${text}`
    : text
}
