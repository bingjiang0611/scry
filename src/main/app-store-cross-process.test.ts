import { afterEach, expect, it } from 'vitest'
import { spawn } from 'node:child_process'
import { build } from 'esbuild'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const WRITER = `
import { pathToFileURL } from 'node:url'
const [storePath, userDataDir, label, count, startAt, hookMs] = process.argv.slice(2)
const { createAppSessionStore } = await import(pathToFileURL(storePath).href)
const spin = (ms) => { const end = Date.now() + ms; while (Date.now() < end) {} }
const store = createAppSessionStore(userDataDir, () => spin(Number(hookMs)))
while (Date.now() < Number(startAt)) spin(1)
for (let index = 0; index < Number(count); index += 1) {
  store.record({ providerId: 'pi', runtimeProvider: 'pi_rpc', externalSessionId: label + '-' + index, cwd: '/w', prompt: 'p' })
}
`

function runWriter(script: string, storeBundle: string, userDataDir: string, label: string, count: number, startAt: number, hookMs: number): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [script, storeBundle, userDataDir, label, String(count), String(startAt), String(hookMs)],
      { cwd: resolve('.'), stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    child.on('exit', (code) => code === 0 ? done() : fail(new Error(`writer ${label} exited ${code}: ${stderr}`)))
  })
}

it('keeps every row when several processes record into the same catalog at once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'scry-catalog-xproc-'))
  dirs.push(root)
  const userDataDir = join(root, 'user-data')
  const script = join(root, 'writer.mjs')
  writeFileSync(script, WRITER)
  const storeBundle = join(root, 'app-store.mjs')
  await build({ entryPoints: [resolve('src/main/app-store.ts')], bundle: true, platform: 'node', format: 'esm', outfile: storeBundle, logLevel: 'silent' })
  const writers = ['a', 'b', 'c']
  const count = 25
  const startAt = Date.now() + 2_500
  await Promise.all(writers.map((label) => runWriter(script, storeBundle, userDataDir, label, count, startAt, 3)))
  const rows = JSON.parse(readFileSync(join(userDataDir, 'app-sessions.json'), 'utf8')) as Array<{ externalSessionId: string }>
  const ids = new Set(rows.map((row) => row.externalSessionId))
  const missing = writers.flatMap((label) => Array.from({ length: count }, (_, index) => `${label}-${index}`)).filter((id) => !ids.has(id))
  expect(missing).toEqual([])
}, 60_000)
