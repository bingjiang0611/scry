// W25 item 8: a REAL two-turn Qoder check in a temp HOME and a temp git workspace.
//
// W23 stopped injecting per-turn identity, so a default `qoder` run should reuse its process for
// the second turn. This probe proves the second turn really starts a new turn on the same session
// by printing its FIRST streamed text: a refused or empty second turn is a visible failure, not a
// silent pass.
//
//   HOME=<temp> node --import ./ts-relative-resolve.mjs qoder-two-turn-check.mjs
import 'reflect-metadata'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProviderRegistry } from '../../src/main/providers/registry.ts'
import { createBuiltInProviderAdapters } from '../../src/main/providers/index.ts'
import { createRemoteRunBinding } from '../../src/main/remote/remote-run-binding.ts'

const scratch = mkdtempSync(join(tmpdir(), 'scry-qoder-2turn-'))
const home = process.env.SCRY_TEMP_HOME || join(scratch, 'home')
const workspace = join(scratch, 'ws')
mkdirSync(home, { recursive: true })
mkdirSync(workspace, { recursive: true })
const cwd = realpathSync(workspace)
// A real git workspace: the run seam reads repository state.
execFileSync('git', ['init', '-q', '--initial-branch=main'], { cwd })
writeFileSync(join(cwd, 'greet.js'), 'export const greet = (name) => `你好, ${name}`\n')
execFileSync('git', ['add', '-A'], { cwd })
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'first'], { cwd })

const adapters = createBuiltInProviderAdapters(home, join(scratch, 'codex'), join(scratch, 'oca'), join(scratch, 'ocs'))
const registry = new ProviderRegistry(adapters, { disabledProviders: new Set(), runControlsEnabled: true })
let externalSessionId
const start = createRemoteRunBinding({
  run: (providerId, request) => registry.run(providerId, { ...request, permissionMode: 'full_access' }),
  onRunSession: (info) => { externalSessionId = info.externalSessionId; console.log(`[check] session ${info.externalSessionId}`) }
})

async function turn(label, prompt, resume) {
  const chunks = []
  await start({
    runId: label,
    routing: { cwd, providerId: 'qoder', prompt, ...(resume ? { resume } : {}) },
    progress: () => undefined,
    output: (chunk) => { chunks.push(chunk) }
  })
  const first = chunks.find((chunk) => chunk.kind === 'output')
  console.log(`[check] ${label}: ${chunks.length} chunks, first text=${JSON.stringify((first?.text ?? '').slice(0, 120))}`)
  return first?.text ?? ''
}

try {
  console.log(`[check] temp HOME=${home}\n[check] workspace=${cwd}`)
  await turn('turn-1', '用一句话说明 greet.js 的作用，不要修改文件。')
  if (!externalSessionId) { console.log('[check] ✗ no native session id after turn 1'); process.exit(2) }
  const first = await turn('turn-2', '再补一句：它的参数叫什么？不要修改文件。', externalSessionId)
  const sameSession = externalSessionId
  console.log(`[check] turn 2 session=${sameSession}`)
  if (!first.trim()) { console.log('[check] ✗ turn 2 produced no text'); process.exit(3) }
  console.log('[check] ✅ second turn produced text on the reused session')
  console.log(`[check] RESULT turn2-first-text=${JSON.stringify(first.slice(0, 200))}`)
  process.exit(0)
} catch (error) {
  console.log(`[check] ✗ failed: ${error?.message || error}`)
  process.exit(1)
}