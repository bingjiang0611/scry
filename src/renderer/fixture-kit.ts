import type { ReactNode } from 'react'

export type FixturePlatform = 'macos' | 'linux' | 'other'

/**
 * A renderer component rendered in isolation by `scripts/renderer-fixtures.mjs`.
 * Fixtures are dev-only: production code never imports a `*.fixture.tsx` file.
 */
export type RendererFixture = {
  /** CSS pixel width of the fixture root. Defaults to 480. */
  readonly width?: number
  /** Fixed CSS pixel height; omit to let the component size the frame. */
  readonly height?: number
  /** Overrides the `data-platform` attribute renderer CSS keys on. Defaults to the host platform. */
  readonly platform?: FixturePlatform
  /** Runs after the stub `window.scry` is installed and before React mounts. */
  readonly setup?: () => void | Promise<void>
  readonly render: () => ReactNode
}

export function defineFixture(fixture: RendererFixture): RendererFixture {
  return fixture
}
