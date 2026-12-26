import { describe, expect, it } from 'vitest'
import type { ProviderId } from '../../shared/provider'
import { PROVIDER_SESSION_CAPABILITIES } from './session-capabilities'
import {
  PROVIDER_RESUME_FAILURE,
  ProviderResumeFailure,
  hasProviderResumeFailureCode,
  withResumeFailureCode
} from './provider-resume-failure'
import { classifyError } from '../error-classify'

// C4: the code is what the fallback decision reads, so every Provider that can resume must produce
// it. Otherwise its automatic fallback can never trigger and a released session strands the user.
const resuming = (Object.keys(PROVIDER_SESSION_CAPABILITIES) as ProviderId[])
  .filter((providerId) => PROVIDER_SESSION_CAPABILITIES[providerId].nativeResume)

describe('C4 resume failure code', () => {
  it('covers every Provider the capability table lets resume', () => {
    expect(resuming.sort()).toEqual(['antigravity', 'claude', 'codex', 'opencode', 'pi', 'qoder', 'rotom'])
  })

  it.each(resuming)('adds the code for %s when its message only says the session is gone', (providerId) => {
    const reported = withResumeFailureCode(providerId, '  session not found  ')
    expect(reported).toBe(`${PROVIDER_RESUME_FAILURE}:   session not found  `)
    expect(hasProviderResumeFailureCode(reported)).toBe(true)
    expect(classifyError(reported, providerId).category).toBe('resume')
  })

  it.each(resuming)('leaves another failure alone for %s', (providerId) => {
    const reported = withResumeFailureCode(providerId, 'MCP server failed to start')
    expect(hasProviderResumeFailureCode(reported)).toBe(false)
    expect(classifyError(reported, providerId).category).not.toBe('resume')
  })

  it('does not stack the code on a message that already carries it', () => {
    const once = new ProviderResumeFailure('thread not found').message
    expect(withResumeFailureCode('codex', once)).toBe(once)
  })

  it('keeps the code when the lost session id contains 429', () => {
    const detail = '原生会话不存在：smoke-session-0a891b63-f117-4297-b01b-f1104e17881f'
    const reported = withResumeFailureCode('claude', detail)
    expect(reported).toBe(`${PROVIDER_RESUME_FAILURE}: ${detail}`)
    expect(hasProviderResumeFailureCode(reported)).toBe(true)
    expect(classifyError(reported, 'claude').category).toBe('resume')
  })
})
