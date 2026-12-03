import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['src/cli/**/*.test.ts', 'src/core/turn-recorder/**/*.test.ts'],
    exclude: ['src/core/turn-recorder/recorder-tests/**', '**/node_modules/**', '**/dist/**'],
    globalSetup: ['./src/core/turn-recorder/test-support/isolated-home-root.ts'],
    setupFiles: ['./src/core/turn-recorder/test-support/user-home-isolation.ts'],
    maxWorkers: 2
  }
})
