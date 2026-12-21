import type { ReactNode } from 'react'

// Fixture bundles run single-file under the production CSP (script-src 'self'),
// while @pierre/diffs initializes its WebAssembly highlighter at module load.
export function parsePatchFiles(): never[] {
  throw new Error('Diff fixtures are not supported: @pierre/diffs is stubbed under the fixture CSP')
}

export function CodeView(): ReactNode {
  throw new Error('Diff fixtures are not supported: @pierre/diffs is stubbed under the fixture CSP')
}

export function WorkerPoolContextProvider({ children }: { children?: ReactNode }): ReactNode {
  return children
}
