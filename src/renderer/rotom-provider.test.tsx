import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import { ProviderGlyph } from './components/ProviderGlyph'
import { isProviderId, PROVIDER_IDS, PROVIDER_LABELS } from '@shared/provider'
import { providerIdForAgentId, runtimeProviderForAgentId } from '@shared/runtime'
import { uiProviderLabel } from './constants/provider-copy'
import { rotomAgentProfileIdOf, usesPiRpcTransport } from './rotom-provider'
import {
  parseRunControlPreferences,
  reconcileSelectedAgentId,
  requestRunControlsForSelectedProvider,
  runControlSendBlockedReason
} from './hooks/integration-model'
import type { DetectedAgent } from './env'

describe('Rotom provider identity', () => {
  it('is an independent Provider that reuses Pi RPC transport', () => {
    expect(PROVIDER_IDS).toContain('rotom')
    expect(PROVIDER_LABELS.rotom).toBe('Rotom')
    expect(uiProviderLabel('rotom')).toBe('Rotom')
    expect(providerIdForAgentId('rotom')).toBe('rotom')
    expect(providerIdForAgentId('rotom:default')).toBe('rotom')
    expect(providerIdForAgentId('rotom:rotom:default')).toBe('rotom')
    expect(runtimeProviderForAgentId('rotom:default')).toBe('pi_rpc')
    expect(rotomAgentProfileIdOf('rotom')).toBe('rotom:default')
    expect(rotomAgentProfileIdOf('rotom:default')).toBe('rotom:default')
    expect(rotomAgentProfileIdOf('rotom:rotom:default')).toBe('rotom:default')
    expect(rotomAgentProfileIdOf('rotom:custom')).toBe('rotom:custom')
    expect(rotomAgentProfileIdOf({ id: 'rotom', agentProfileId: 'rotom:0123456789abcdef' }))
      .toBe('rotom:0123456789abcdef')
    expect(usesPiRpcTransport('rotom')).toBe(true)
    expect(isProviderId('rotom')).toBe(true)
    expect(usesPiRpcTransport('codex')).toBe(false)
  })

  it('does not turn the historical Pi profile into Rotom', () => {
    expect(usesPiRpcTransport('pi')).toBe(true)
    expect(providerIdForAgentId('pi:rotom')).toBe('pi')
    expect(uiProviderLabel('pi:rotom')).toBe('pi:rotom')
    expect(runtimeProviderForAgentId('pi:rotom')).toBe('pi_rpc')
    expect(rotomAgentProfileIdOf('pi:rotom')).toBeUndefined()
    expect(rotomAgentProfileIdOf({ id: 'pi:rotom', agentProfileId: 'rotom:default' })).toBeUndefined()
  })

  it('renders its own brand mark and a neutral fallback for unknown ids', () => {
    const rotom = renderToStaticMarkup(<ProviderGlyph provider="rotom" label="Rotom" />)
    expect(rotom).toContain('data-provider="rotom"')
    expect(rotom).toContain('aria-label="Rotom"')
    expect(rotom).not.toContain('data-provider="pi"')
    const unknown = renderToStaticMarkup(<ProviderGlyph provider={'future' as never} />)
    expect(unknown).toContain('data-provider="future"')
    expect(unknown).toContain('<svg')
  })

  it('keeps Rotom preferences and controls separate from Pi', () => {
    const raw = JSON.stringify({
      selectedAgentId: 'rotom:default',
      controlsByProvider: {
        pi: { permissionMode: 'default' },
        rotom: { permissionMode: 'full_access', effort: 'high' }
      }
    })
    const parsed = parseRunControlPreferences(raw)
    expect(parsed.selectedAgentId).toBe('rotom:default')
    expect(parsed.controlsByProvider.rotom).toEqual({ permissionMode: 'full_access', effort: 'high' })
    expect(parsed.controlsByProvider.pi).toEqual({ permissionMode: 'default' })
  })

  it('keeps a selected Rotom agent inside its own Provider when reconciling inventory', () => {
    const detected: DetectedAgent[] = [
      { id: 'pi', name: 'Pi', bin: 'pi', path: '/bin/pi', health: { state: 'unavailable', transport: 'rpc' } },
      { id: 'rotom:default', name: 'Rotom', bin: 'rotom', path: '/bin/rotom' }
    ]
    expect(reconcileSelectedAgentId('rotom', detected)).toBe('rotom:default')
    expect(reconcileSelectedAgentId('pi', detected)).toBe('pi')
  })

  it('requests Rotom controls under its registered profile and does not apply Pi approval defaults', async () => {
    const request = vi.fn(async () => 'ok')
    await requestRunControlsForSelectedProvider('rotom', '/repo', request, 'rotom:default')
    expect(request).toHaveBeenCalledWith({ providerId: 'rotom', agentProfileId: 'rotom:default', cwd: '/repo' })
    // Pi RPC Providers have no default approval mode: Rotom follows Pi's cold-catalog block.
    expect(runControlSendBlockedReason('rotom', null, true, { permissionMode: 'default' }))
      .toBe(runControlSendBlockedReason('pi', null, true, { permissionMode: 'default' }))
  })
})
