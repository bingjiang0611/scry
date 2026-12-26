import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { DetectedAgent } from '../env'
import { CliPicker } from './CliPicker'

const menuActions = vi.hoisted(() => new Map<string, () => void>())
vi.mock('./primitives/Menu', async (load) => {
  const menu = await load<typeof import('./primitives/Menu')>()
  return {
    ...menu,
    MenuItem(props: Omit<React.ComponentProps<typeof menu.MenuItem>, 'onClick'> & { onClick?: () => void }) {
      if (typeof props.children === 'string' && typeof props.onClick === 'function') {
        menuActions.set(props.children, props.onClick)
      }
      return <menu.MenuItem {...props} />
    }
  }
})

const detected: DetectedAgent = {
  id: 'pi:rotom', name: 'Pi · Rotom', bin: 'rotom', path: '/runtime/rotom', version: '0.1.26'
}
const saved: DetectedAgent = { ...detected, id: 'pi:564f7a994e4e34da' }

function picker(agents: DetectedAgent[], selectedId = detected.id): string {
  return renderToStaticMarkup(<CliPicker agents={agents} selectedId={selectedId} onSelect={() => {}} onRemovePi={() => {}} open />)
}

function choices(markup: string): string[] {
  return [...markup.matchAll(/class="mitem agent-option-pick" data-agent-id="([^"]+)"/g)].map((match) => match[1])
}

describe('Pi picker launcher aliases', () => {
  it('shows only the detected entry for a shared launcher, regardless of catalog order', () => {
    for (const agents of [[detected, saved], [saved, detected]]) {
      const markup = picker(agents)
      expect(choices(markup)).toEqual([detected.id])
      expect(markup).toContain('系统检测 · 0.1.26')
      expect(markup).not.toContain('agent-option-remove')
      expect(agents).toHaveLength(2)
    }
  })

  it('preserves the selected historical identity instead of switching its session', () => {
    const markup = picker([detected, saved], saved.id)
    expect(choices(markup)).toEqual([saved.id])
    expect(markup).toContain('自定义 Profile · 0.1.26')
    expect(markup).toContain('aria-label="Agent 管理"')
    expect(markup).toMatch(new RegExp(`role="option"[^>]*data-agent-id="${saved.id}"[^>]*aria-selected="true"`))
    expect(markup).not.toContain('agent-option-remove')
    expect(markup).not.toContain('当前')
  })

  it('keeps same-name/version profiles that launch different executables', () => {
    expect(choices(picker([detected, { ...saved, path: '/another/rotom' }]))).toEqual([detected.id, saved.id])
  })

  it('retains saved profiles when the launcher is no longer detected', () => {
    expect(choices(picker([saved], saved.id))).toEqual([saved.id])
  })

  it('does not treat remote host labels as launcher identity', () => {
    const remoteDefault = { ...detected, id: 'pi', path: 'Host · pi' }
    const remoteProfile = { ...saved, id: 'pi:pi:564f7a994e4e34da', path: 'Host · pi' }
    expect(choices(picker([remoteDefault, remoteProfile], remoteDefault.id))).toEqual([remoteDefault.id, remoteProfile.id])
  })

  it('lists every remote Pi profile whose registered id uses pi:default or pi:rotom', () => {
    const remoteDefault = { ...detected, id: 'pi:default', name: 'Pi', path: 'Host · pi' }
    const remoteRotom = { ...detected, id: 'pi:rotom', name: 'Pi · Rotom', path: 'Host · pi' }
    const remoteProfile = { ...saved, id: 'pi:0123456789abcdef', name: 'Pi · custom', path: 'Host · pi' }
    expect(choices(picker([remoteDefault, remoteRotom, remoteProfile], remoteDefault.id)))
      .toEqual([remoteDefault.id, remoteRotom.id, remoteProfile.id])
  })

  it('collapses aliases while a different Provider is selected', () => {
    const claude: DetectedAgent = { id: 'claude', name: 'Claude', bin: 'claude', path: '/bin/claude' }
    expect(choices(picker([claude, detected, saved], claude.id))).toEqual([detected.id])
  })
})

describe('Agent Profile label', () => {
  it('distinguishes local Rotom profiles from legacy registrations, PATH and remote launchers', () => {
    const id = 'rotom:0123456789abcdef'
    const local = { id, agentProfileId: id, path: '/custom/bin/rotom', name: 'Custom', bin: 'rotom' }
    const direct = { ...local, registrationId: id }
    const legacy = { ...local, registrationId: 'pi:0123456789abcdef' }
    const available = picker([direct, { ...local, id: 'rotom:default', agentProfileId: 'rotom:default', name: 'Detected' }], id)
    expect(available).toContain('移除 Rotom Profile：Custom')
    expect(available).not.toContain('移除 Rotom Profile：Detected')
    const projected = picker([legacy], id)
    expect(projected).toContain('来自旧 Pi 配置')
    expect(projected).toContain('移除旧 Pi 配置：Custom')
    expect(projected).not.toContain('移除 Rotom Profile')
    expect(picker([{ ...direct, path: 'Host · rotom' }], id)).not.toContain('移除')
    expect(renderToStaticMarkup(<CliPicker agents={[direct]} selectedId={id} onSelect={() => {}} open />))
      .not.toContain('移除')
  })

  it('passes the exact stored key only when the corresponding management item is chosen', () => {
    const rotom = 'rotom:0123456789abcdef'
    const legacy = 'pi:fedcba9876543210'
    const remove = vi.fn()
    const select = vi.fn()
    menuActions.clear()
    renderToStaticMarkup(<CliPicker agents={[
      { id: rotom, registrationId: rotom, name: 'Direct', bin: 'rotom', path: '/one/bin/rotom' },
      { id: 'rotom:fedcba9876543210', registrationId: legacy, name: 'Old', bin: 'rotom', path: '/two/bin/rotom' },
      { id: 'rotom:default', name: 'Detected', bin: 'rotom', path: '/three/bin/rotom' }
    ]} selectedId={rotom} onSelect={select} onRemovePi={remove} open />)
    expect(remove).not.toHaveBeenCalled()
    menuActions.get('移除旧 Pi 配置：Old')!()
    expect(remove.mock.calls).toEqual([[legacy]])
    menuActions.get('移除 Rotom Profile：Direct')!()
    expect(remove.mock.calls).toEqual([[legacy], [rotom]])
    expect(select).not.toHaveBeenCalled()
  })

  it('retains the full long name in text and tooltip', () => {
    const name = 'Claude · A deliberately long workspace Agent Profile name'
    const markup = picker([{ ...detected, name }])
    expect(markup).toContain(`<span title="${name}">${name}</span>`)
  })
})
