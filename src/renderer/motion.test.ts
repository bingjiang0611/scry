import { fileURLToPath } from 'node:url'
import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { MOTION, ENTRANCE, prefersReducedMotion, subscribeReducedMotion } from './motion'

const css = readFileSync(fileURLToPath(new URL('./motion.css', import.meta.url)), 'utf8')

function cssValue(name: string): string {
  return css.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1].trim() ?? ''
}

function transitionErrors(source: string): string[] {
  const errors: string[] = []
  for (const match of source.matchAll(/\btransition\s*:\s*([^;]+)/g)) {
    const value = match[1].trim()
    if (value !== 'none' && !value.includes('var(--ease-')) errors.push(`missing role curve: ${value}`)
    if (value.includes('linear')) errors.push(`linear transition: ${value}`)
  }
  return errors
}

describe('motion tokens', () => {
  it('keeps CSS and TypeScript token values aligned', () => {
    expect(MOTION).toEqual({
      durationHover: 120,
      durationSm: 200,
      durationMd: 250,
      durationLg: 400,
      durationExitSm: 150,
      durationExitMd: 200,
      durationReduced: 150,
      durationOvershoot: 300,
      easeOut: 'cubic-bezier(0, 0, 0.58, 1)',
      easeOutStrong: 'cubic-bezier(0.22, 1, 0.36, 1)',
      easeIn: 'cubic-bezier(0.42, 0, 1, 1)',
      easeInOut: 'cubic-bezier(0.42, 0, 0.58, 1)',
      easeOvershoot: 'cubic-bezier(0.34, 1.56, 0.64, 1)',
      easeSpring: 'linear(0, .32, .78, 1.04, 1.09, 1.06, 1.02, 1, .99, .99, 1)'
    })
    expect(cssValue('--duration-hover')).toBe(`${MOTION.durationHover}ms`)
    expect(cssValue('--duration-sm')).toBe(`${MOTION.durationSm}ms`)
    expect(cssValue('--duration-md')).toBe(`${MOTION.durationMd}ms`)
    expect(cssValue('--duration-lg')).toBe(`${MOTION.durationLg}ms`)
    expect(cssValue('--duration-exit-sm')).toBe(`${MOTION.durationExitSm}ms`)
    expect(cssValue('--duration-exit-md')).toBe(`${MOTION.durationExitMd}ms`)
    expect(cssValue('--duration-reduced')).toBe(`${MOTION.durationReduced}ms`)
    expect(cssValue('--duration-overshoot')).toBe(`${MOTION.durationOvershoot}ms`)
    expect(cssValue('--ease-out')).toBe(MOTION.easeOut)
    expect(cssValue('--ease-out-strong')).toBe(MOTION.easeOutStrong)
    expect(cssValue('--ease-in')).toBe(MOTION.easeIn)
    expect(cssValue('--ease-in-out')).toBe(MOTION.easeInOut)
    expect(cssValue('--ease-overshoot')).toBe(MOTION.easeOvershoot)
    expect(css).toContain(`--ease-spring: ${MOTION.easeSpring}`)
  })

  it('keeps every renderer CSS transition on a named role curve', () => {
    const root = fileURLToPath(new URL('.', import.meta.url))
    const files = readdirSync(root, { recursive: true }).filter((file): file is string => typeof file === 'string' && file.endsWith('.css'))
    expect(files.length).toBeGreaterThan(0)
    for (const file of files) {
      const source = readFileSync(`${root}${file}`, 'utf8')
      expect(transitionErrors(source), file).toEqual([])
      expect(source, file).not.toMatch(/--dur-|--ease-struct|--ease-exit/)
      expect(source, file).not.toMatch(/@keyframes (?:overlay-menu-in|overlay-menu-out|surface-menu-in|modal-dialog-in|modal-dialog-out)/)
      if (file !== 'motion.css') expect(source, file).not.toContain('cubic-bezier(')
    }
    expect(transitionErrors('.bad { transition: transform 100ms linear; }')).toEqual([
      'missing role curve: transform 100ms linear',
      'linear transition: transform 100ms linear'
    ])
  })

  it('drives overlay entrances from one token set per kind', () => {
    // A kind supplies duration, curve, opacity, step and squash; direction rules pick the axis.
    for (const kind of ['menu', 'submenu', 'tooltip']) {
      for (const token of ['duration', 'curve', 'opacity']) expect(css).toContain(`--enter-${kind}-${token}:`)
    }
    for (const token of ['offset', 'squash', 'cross']) expect(css).toContain(`--enter-menu-${token}:`)
    expect(css).toContain('--enter-step-x')
    expect(css).toMatch(/@keyframes enter-pop \{\s*from \{\s*transform: translate\(var\(--enter-step-x, 0px\), var\(--enter-step-y, 0px\)\)\s*scale\(var\(--enter-scale-x, 1\), var\(--enter-scale-y, 1\)\);/)
    // Above the trigger the step points down toward it; below the trigger it points up.
    expect(css).toMatch(/\.menu,\s*\.model-effort-popover,\s*\.permission-mode-popover \{\s*--enter-step-y: var\(--enter-kind-offset\);/)
    expect(css).toMatch(/\.surface-menu,\s*\.ctxmenu \{\s*--enter-step-y: calc\(var\(--enter-kind-offset\) \* -1\);/)
    // Opacity spends half the transform's time; leaving is short and never bounces.
    expect(css).toContain('enter-fade var(--enter-kind-opacity) ease backwards')
    expect(css).toContain('enter-out var(--enter-exit-duration) var(--ease-in) both')
  })

  it('lands a centred dialog on a sampled spring and recedes the page behind it', () => {
    expect(css).toContain('--enter-panel-duration: 180ms;')
    expect(css).toContain('--enter-panel-opacity: 80ms;')
    expect(css).toContain('--enter-panel-offset: 8px;')
    expect(css).toContain('--enter-panel-scale: 0.94;')
    // The compositor form is a sampled spring; the plain curve stays as the fallback.
    expect(css).toContain('--enter-panel-curve: cubic-bezier(0.18, 1.32, 0.32, 1);')
    expect(css).toContain('--enter-panel-curve: linear(0, 0.0617')
    // The content behind recedes into its own background without a bounce.
    expect(css).toContain(":root[data-modal-layer='modal'] .app")
    expect(css).toContain('blur(var(--enter-recede-blur))')
  })

  it('stages an expanding section, its rows, a notice and a view change', () => {
    // The container leads; its content follows by the lag token.
    expect(css).toContain('--enter-content-duration: 280ms;')
    expect(cssValue('--enter-content-exit-duration')).toBe(`${ENTRANCE.contentExitMs}ms`)
    expect(css).toContain('animation: enter-content-in var(--enter-content-lag-duration) var(--enter-content-curve) var(--enter-content-lag) backwards;')
    // Rows rise together and stop staggering after the cap.
    expect(css).toContain('animation-delay: calc(min(var(--i, 0), var(--enter-list-cap)) * var(--enter-list-stagger));')
    expect(css).toContain('--enter-list-rise: 8px;')
    expect(css).toContain('--enter-list-stagger: 30ms;')
    // A notice comes from its edge and settles on a sampled spring.
    expect(css).toContain('--enter-toast-offset: 12px;')
    expect(css).toContain('--enter-toast-scale: 0.96;')
    expect(css).toContain('--enter-toast-curve: linear(0, 0.065')
    // A surface takes over without a bounce.
    expect(css).toContain('--enter-view-offset: 8px;')
    expect(css).toContain('--enter-view-opacity: 160ms;')
    // Leaving keeps the shorter exit budget; the tuning panel reads it as a number.
    expect(cssValue('--enter-exit-duration')).toBe(`${MOTION.durationExitSm}ms`)
  })

  it('reduces only existing transition durations instead of animating static elements', () => {
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'))
    for (const name of ['--duration-hover', '--duration-sm', '--duration-md', '--duration-lg', '--duration-exit-sm', '--duration-exit-md', '--duration-overshoot']) {
      expect(reduced).toContain(`${name}: var(--duration-reduced)`)
    }
    const globalCss = readFileSync(fileURLToPath(new URL('./styles-settings-inventory.css', import.meta.url)), 'utf8')
    const universal = globalCss.match(/\*,\s*\*::before,\s*\*::after\s*\{([^}]*)\}/)
    expect(universal?.[1]).toBeDefined()
    expect(universal?.[1]).not.toContain('transition-duration')
  })

  it('tracks live reduced-motion media changes and unsubscribes', () => {
    let matches = false
    let listener: ((event: MediaQueryListEvent) => void) | undefined
    const media = {
      get matches() { return matches },
      media: '(prefers-reduced-motion: reduce)',
      addEventListener: (_type: string, callback: (event: MediaQueryListEvent) => void) => { listener = callback },
      removeEventListener: (_type: string, callback: (event: MediaQueryListEvent) => void) => { if (listener === callback) listener = undefined }
    } as unknown as MediaQueryList
    vi.stubGlobal('window', { matchMedia: vi.fn(() => media) })
    try {
      expect(prefersReducedMotion()).toBe(false)
      const changed = vi.fn()
      const unsubscribe = subscribeReducedMotion(changed)
      matches = true
      listener?.({ matches: true, media: media.media } as MediaQueryListEvent)
      expect(prefersReducedMotion()).toBe(true)
      expect(changed).toHaveBeenCalledExactlyOnceWith(true)
      unsubscribe()
      matches = false
      listener?.({ matches: false, media: media.media } as MediaQueryListEvent)
      expect(changed).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
