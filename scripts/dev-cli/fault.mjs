import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { assertWritableTarget, loadInstance, withInstanceLock, writeAtomicJson } from './registry.mjs'
import { DevCliError, EXIT_CONFLICT } from './protocol.mjs'

export const faultKinds = Object.freeze(/** @type {const} */ (['ipc-count', 'fork-lost', 'send-lost', 'late-history']))
/** @typedef {typeof faultKinds[number]} Fault */
/** @typedef {{repoRoot: string, id: string}} Target */
/** @typedef {{token: string, kind: Fault, phase: 'before-commit'|'after-commit', conv?: string, prompt?: string, released: boolean}} Arm */

/** @param {string} path @param {any} missing */
function readJson(path, missing) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch (error) {
    if (error?.code === 'ENOENT') return missing
    throw error
  }
}

/** @param {string} root */
function paths(root) {
  const dir = join(root, 'fault')
  assertWritableTarget(dir)
  return { dir, arm: join(dir, 'arm.json'), receipt: join(dir, 'receipt.json'), counts: join(dir, 'counts.json') }
}

/** @param {Target} target */
function resolvePaths({ repoRoot, id }) {
  const record = loadInstance(repoRoot, id)
  if (!record.faultHarness || typeof record.root !== 'string' || record.state === 'destroyed') {
    throw new DevCliError('This instance was not started with --fault-harness', { code: 'fault_harness_required', exitCode: EXIT_CONFLICT })
  }
  return { id: record.id, ...paths(record.root) }
}

/** @param {{instanceRoot: string, runtimeRoot: string, appVersion: string}} options */
export function prepareFaultBootstrap({ instanceRoot, runtimeRoot, appVersion }) {
  const files = paths(instanceRoot)
  mkdirSync(files.dir, { recursive: true, mode: 0o700 })
  const main = join(files.dir, 'index.mjs')
  writeAtomicJson(join(files.dir, 'package.json'), { name: 'scry', version: appVersion, type: 'module', main: 'index.mjs' })
  writeFileSync(main, `
    import { app, ipcMain } from 'electron'
    import { readFileSync, renameSync, writeFileSync } from 'node:fs'
    app.setAppPath(${JSON.stringify(runtimeRoot)})
    const files = ${JSON.stringify(files)}
    const read = (path, fallback) => {
      try { return JSON.parse(readFileSync(path, 'utf8')) } catch (error) {
        if (error.code === 'ENOENT') return fallback
        throw error
      }
    }
    const write = (path, value) => {
      const tmp = path + '.writing'
      writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 })
      renameSync(tmp, path)
    }
    const counts = Object.assign(Object.create(null), read(files.counts, {}))
    const handle = ipcMain.handle.bind(ipcMain)
    let pendingRelease
    setInterval(() => {
      if (!pendingRelease) return
      const arm = read(files.arm, null)
      if (arm?.token === pendingRelease.token && !arm.released) return
      const { sender, runId } = pendingRelease
      pendingRelease = undefined
      if (!sender.isDestroyed()) sender.send('agent:dataUpdated', { kind: 'turn_recorded', runId })
    }, 150).unref()
    const trigger = (config, runId) => {
      if (read(files.arm, null)?.token !== config.token) return false
      const prev = read(files.receipt, null)
      if (prev?.token === config.token) return false
      write(files.receipt, { token: config.token, triggerCount: 1, observedRunId: runId ?? null })
      return true
    }
    ipcMain.handle = (channel, listener) => handle(channel, async (...args) => {
      counts[channel] = (counts[channel] ?? 0) + 1
      write(files.counts, counts)
      const arm = read(files.arm, null)
      if (!arm || arm.released) return listener(...args)
      if (arm.kind === 'ipc-count') trigger(arm)
      const input = args[1]
      if (arm.kind === 'late-history' && channel === 'conversation:read' && input === arm.conv) {
        const page = await listener(...args)
        const turn = page?.turns?.find(turn => turn.history?.userText === arm.prompt &&
          turn.delivery.outcome === 'completed' && page.summary.activeRunId !== turn.runId)
        const current = read(files.arm, null)
        if (!turn || current?.token !== arm.token || current.released) return page
        const previous = read(files.receipt, null)
        if (previous?.token === arm.token && previous.observedRunId !== turn.runId) return page
        trigger(arm, turn.runId)
        pendingRelease = { token: arm.token, runId: turn.runId, sender: args[0].sender }
        return { ...page, turns: page.turns.map(item => {
          if (item.runId !== turn.runId) return item
          const { history, ...pending } = item
          return { ...pending, unavailableReason: 'fixture: archive pending' }
        }) }
      }
      const lost = (arm.kind === 'send-lost' && channel === 'conversation:send') ||
        (arm.kind === 'fork-lost' && ['conversation:fork', 'conversation:createSideChat'].includes(channel))
      if (!lost || (arm.conv !== undefined && ![input?.conversationId, input?.sourceConversationId, input?.source?.conversationId].includes(arm.conv)) ||
          (arm.prompt !== undefined && input?.prompt !== arm.prompt)) return listener(...args)
      const fail = () => { throw new Error('fixture: ' + arm.kind + ' ' + arm.phase) }
      if (arm.phase === 'before-commit' && trigger(arm)) fail()
      const result = await listener(...args)
      if (arm.phase === 'after-commit' && trigger(arm, result?.runId ?? result?.fork?.runId ?? result?.delivery?.runId)) fail()
      return result
    })
    await import(${JSON.stringify(pathToFileURL(join(runtimeRoot, 'out/main/index.js')).href)})
  `, { mode: 0o600 })
  return files.dir
}

/** @param {Target & {kind: Fault, phase?: Arm['phase'], conv?: string, prompt?: string}} options */
export function faultArm({ repoRoot, id, kind, phase = 'after-commit', conv, prompt }) {
  if (!faultKinds.includes(kind) || !['before-commit', 'after-commit'].includes(phase) ||
      (kind === 'late-history' && (!conv || !prompt || phase !== 'after-commit'))) {
    throw new DevCliError('Invalid fault kind, phase or scope', { code: 'invalid_fault' })
  }
  const files = resolvePaths({ repoRoot, id })
  return withInstanceLock(repoRoot, files.id, () => {
    writeAtomicJson(files.arm, { token: randomUUID(), kind, phase, conv, prompt, released: false })
    return faultStatus({ repoRoot, id: files.id })
  })
}

/** @param {Target} target */
export function faultStatus(target) {
  const files = resolvePaths(target)
  /** @type {Arm|null} */
  const config = readJson(files.arm, null)
  const observed = config && readJson(files.receipt, null)
  const receipt = observed?.token === config?.token ? observed : null
  return { kind: config?.kind ?? null, armed: Boolean(config && !config.released && (!receipt || config.kind === 'late-history' || config.kind === 'ipc-count')),
    triggered: Boolean(receipt), triggerCount: receipt?.triggerCount ?? 0, observedRunId: receipt?.observedRunId ?? null,
    released: config?.released ?? false, ipcCounts: readJson(files.counts, {}) }
}

/** @param {Target & {kind: Fault}} target */
export function faultRelease({ repoRoot, id, kind }) {
  const files = resolvePaths({ repoRoot, id })
  return withInstanceLock(repoRoot, files.id, () => {
    const config = readJson(files.arm, null)
    if (kind !== 'late-history' || config?.kind !== kind) throw new DevCliError('No armed late-history fault', { code: 'fault_not_armed', exitCode: EXIT_CONFLICT })
    writeAtomicJson(files.arm, { ...config, released: true })
    return faultStatus({ repoRoot, id: files.id })
  })
}

/** @param {Target} target */
export function faultClear({ repoRoot, id }) {
  const files = resolvePaths({ repoRoot, id })
  return withInstanceLock(repoRoot, files.id, () => {
    rmSync(files.arm, { force: true })
    rmSync(files.receipt, { force: true })
    return faultStatus({ repoRoot, id: files.id })
  })
}
