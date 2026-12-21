import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import type { FixturePlatform, RendererFixture } from './fixture-kit'
import { applyTheme, type AppTheme } from './theme'

type FixtureModule = Record<string, unknown>
export type FixtureRegistry = Record<string, { module: FixtureModule; exportName: string }>

type FixtureGlobal = {
  __scryFixtureState?: 'ready' | 'error'
  __scryFixtureError?: string
  __scryFixtureMeta?: {
    width: number
    height: number
    bounds: { x: number; y: number; width: number; height: number }
  }
  __scryFixtureApplyTheme?: (theme: AppTheme) => Promise<void>
  __scryFixtureMeasure?: () => Promise<NonNullable<FixtureGlobal['__scryFixtureMeta']>>
}

const fixtureGlobal = window as typeof window & FixtureGlobal

function settle(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
  })
}

function installFixtureApi(): void {
  if (window.scry && typeof window.scry === 'object') return
  const stub = new Proxy({}, {
    get(_target, property) {
      if (typeof property !== 'string') return undefined
      return () => {
        if (/^(?:on|subscribe)[A-Z]/.test(property)) return () => {}
        if (/^(?:is|has|can)[A-Z]/.test(property)) return false
        return Promise.resolve(undefined)
      }
    }
  })
  Object.defineProperty(window, 'scry', { value: stub, configurable: true, writable: true })
}

function hostPlatform(): FixturePlatform {
  if (typeof navigator === 'undefined') return 'other'
  const platform = navigator.platform.toLowerCase()
  if (platform.startsWith('mac')) return 'macos'
  if (platform.startsWith('linux')) return 'linux'
  return 'other'
}

async function boundsOf(element: HTMLElement): Promise<NonNullable<FixtureGlobal['__scryFixtureMeta']>> {
  const rect = element.getBoundingClientRect()
  return {
    width: element.offsetWidth,
    height: element.offsetHeight,
    bounds: {
      x: Math.max(0, Math.floor(rect.left)),
      y: Math.max(0, Math.floor(rect.top)),
      width: Math.ceil(rect.width),
      height: Math.ceil(rect.height)
    }
  }
}

export function startFixtureRuntime(registry: FixtureRegistry): void {
  const params = new URLSearchParams(location.search)
  const id = params.get('fixture') ?? ''
  const entry = registry[id]
  const rootElement = document.getElementById('root')
  const themeParam = params.get('theme') === 'light' ? 'light' : 'dark'
  const platformParam = params.get('platform')

  fixtureGlobal.__scryFixtureApplyTheme = async (theme) => {
    applyTheme(theme, document.documentElement)
    await settle()
    if (rootElement) fixtureGlobal.__scryFixtureMeta = await boundsOf(rootElement)
  }
  fixtureGlobal.__scryFixtureMeasure = async () => {
    if (!rootElement) throw new Error('Fixture root element is missing.')
    await settle()
    const meta = await boundsOf(rootElement)
    fixtureGlobal.__scryFixtureMeta = meta
    return meta
  }

  const boot = async (): Promise<void> => {
    if (!entry) throw new Error(`Unknown fixture: ${id}`)
    if (!rootElement) throw new Error('Fixture root element is missing.')
    const fixture = entry.module[entry.exportName] as RendererFixture | undefined
    if (!fixture) throw new Error(`Fixture export is missing: ${id}`)

    const platform: FixturePlatform = fixture.platform
      ?? (platformParam === 'macos' || platformParam === 'linux' ? platformParam : hostPlatform())
    document.documentElement.dataset.platform = platform
    applyTheme(themeParam, document.documentElement)
    document.body.style.margin = '0'
    document.body.style.background = 'var(--bg)'

    installFixtureApi()
    await fixture.setup?.()

    const width = fixture.width ?? 480
    rootElement.style.width = `${width}px`
    rootElement.style.background = 'var(--bg)'
    rootElement.style.color = 'var(--fg)'
    if (fixture.height !== undefined) rootElement.style.height = `${fixture.height}px`

    const root = createRoot(rootElement)
    flushSync(() => root.render(<>{fixture.render()}</>))
    await settle()
    await document.fonts?.ready
    await settle()
    fixtureGlobal.__scryFixtureMeta = await boundsOf(rootElement)
    fixtureGlobal.__scryFixtureState = 'ready'
  }

  void boot().catch((error: unknown) => {
    fixtureGlobal.__scryFixtureError = error instanceof Error ? error.message : String(error)
    fixtureGlobal.__scryFixtureState = 'error'
    console.error('[scry-fixture] boot failed', error)
  })
}
