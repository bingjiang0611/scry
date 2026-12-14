import { createRoot } from 'react-dom/client'
import { App } from './App'
import { ErrorBoundary } from './components/ErrorBoundary'
import { applyTheme, browserThemeStorage, readStoredTheme } from './theme'
import { installRendererPerformanceMonitor } from './performance-monitor'
import { detectRendererPlatform } from './platform'
import { installOverflowTitles } from './overflow-title'
import './styles.css'
import './motion.css'
import './analytics-page.css'
import './inventory-evidence.css'
import './session-evidence.css'
import './codex-alignment.css'
import './styles-streaming.css'

document.documentElement.dataset.platform = detectRendererPlatform()
const syncPageVisibility = (): void => {
  document.documentElement.dataset.pageVisibility = document.visibilityState
}
syncPageVisibility()
document.addEventListener('visibilitychange', syncPageVisibility)
applyTheme(readStoredTheme(browserThemeStorage()), document.documentElement)
const disposeOverflowTitles = installOverflowTitles(document)

let disposePerformanceMonitor: (() => void) | null = null
void window.scry.performanceDiagnosticsEnabled?.().then((enabled) => {
  if (!enabled || typeof window.scry.reportRendererPerformance !== 'function') return
  disposePerformanceMonitor = installRendererPerformanceMonitor((sample) => {
    void window.scry.reportRendererPerformance?.(sample).catch(() => {})
  })
}).catch(() => {})
window.addEventListener('pagehide', () => {
  document.removeEventListener('visibilitychange', syncPageVisibility)
  disposeOverflowTitles()
  disposePerformanceMonitor?.()
  disposePerformanceMonitor = null
}, { once: true })

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>
)

// Development-only entrance tuning panel. `import.meta.env.DEV` lets the bundler drop
// this branch, and with it the panel's module and stylesheet, from the packaged app.
if (import.meta.env.DEV) {
  void import('./components/dev/EnterTuning').then(({ EnterTuning }) => {
    const host = document.createElement('div')
    document.body.append(host)
    createRoot(host).render(<EnterTuning />)
  })
}
