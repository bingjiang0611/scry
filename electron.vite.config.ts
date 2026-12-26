import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import { performanceBuildId } from './src/main/performance-build-id'

// The App's version as app.getVersion() reports it (package.json), baked into the main
// bundle so the supervisor can take it from its own build (build-identity.ts).
const appVersion = (JSON.parse(readFileSync(resolve('package.json'), 'utf8')) as { version: string }).version
const production = process.env.NODE_ENV === 'production'

// externalizeDepsPlugin：把 dependencies（尤其 @anthropic-ai/claude-agent-sdk）排除出 main bundle，
// 保留在 node_modules 里——SDK 的 query() 底层要 spawn 它自带的 cli.js，被 bundle 进去就 spawn 不了。
export default defineConfig({
  main: {
    define: {
      __SCRY_BUILD_ID__: JSON.stringify(performanceBuildId(process.cwd())),
      __SCRY_APP_VERSION__: JSON.stringify(appVersion)
    },
    plugins: [externalizeDepsPlugin()],
    // Compact the main and daemon bundles without renaming symbols in crash reports.
    esbuild: production ? {
      minifyWhitespace: true,
      minifyIdentifiers: false,
      minifySyntax: false,
      lineLimit: 160,
      legalComments: 'inline'
    } : undefined,
    build: {
      minify: production ? 'esbuild' : false,
      rollupOptions: { input: {
        index: resolve('src/main/index.ts'),
        // The daemon runs on the same Electron binary with ELECTRON_RUN_AS_NODE=1,
        // so it is a main-process entry: same bundle format, no renderer/preload.
        daemon: resolve('src/daemon/main.ts'),
        'daemon-supervisor': resolve('src/daemon/supervisor-main.ts'),
        'host-cli': resolve('src/daemon/host-cli-main.ts'),
        'terminal-recording-worker': resolve('src/main/terminal-recording-worker.ts'),
        'run-output-file-worker': resolve('src/main/remote/run-output-file-worker.ts'),
        'transcript-parser-worker': resolve('src/main/transcript-parser-worker.ts')
      } }
    }
  },
  preload: {
    build: {
      // Electron's sandboxed preload loader executes CommonJS even when the app
      // package is ESM. An .mjs preload is parsed as a classic script in the
      // packaged app and never exposes the contextBridge API. Keep this as one
      // bundled file: sandboxed preload can only require Electron and built-ins.
      rollupOptions: {
        input: { index: resolve('src/preload/index.ts') },
        output: { format: 'cjs', entryFileNames: '[name].cjs', inlineDynamicImports: true }
      }
    }
  },
  renderer: {
    root: 'src/renderer',
    // React Refresh injects an inline preamble that the renderer CSP correctly blocks.
    // Keep development fail-closed and use full reloads instead of weakening script-src.
    server: { hmr: false },
    worker: { format: 'es' },
    resolve: {
      alias: { '@shared': resolve('src/shared') }
    },
    build: {
      rollupOptions: { input: { index: resolve('src/renderer/index.html') } }
    },
    plugins: [react()]
  }
})
