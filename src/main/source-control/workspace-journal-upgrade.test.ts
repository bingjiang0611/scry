import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ScStore, type StoredOperation } from './store'
import type { WorkspacePlan } from './workspace-journal'

let root: string
let folder: string
const repositoryId = '1'.repeat(64)
const ref = { operationId: randomUUID(), repositoryId }
const head = '2'.repeat(40)
const plan: WorkspacePlan = {
  head, worktreeId: '3'.repeat(24), branchRef: 'refs/heads/feature', cwd: '/tmp/worktree', write: 'create'
}

function receipt(completed: boolean): StoredOperation {
  return {
    version: 1, commonDir: '/project/.git', requestHash: '4'.repeat(64), acknowledged: false,
    operation: {
      id: ref.operationId, repositoryId, action: 'prepareWorkspace', status: completed ? 'succeeded' : 'running',
      message: completed ? 'created' : 'creating', startedAt: Date.now()
    },
    intent: { workspace: completed
      ? { phase: 'prepared', plan: { ...plan }, prepared: {
        operationId: ref.operationId, repositoryId: '5'.repeat(64), head, branchRef: plan.branchRef,
        cwd: plan.cwd, worktreeId: plan.worktreeId
      } }
      : { phase: 'git_requested', plan: { ...plan }, creationPending: true } }
  }
}

async function interruptedAndRetried(pending: StoredOperation, completed: StoredOperation) {
  const left = join(folder, ref.operationId + '.worktree-v1')
  const right = join(folder, ref.operationId + '.json')
  await writeFile(left, JSON.stringify(pending))
  await writeFile(right, JSON.stringify(completed))
  return { left, right }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'scry-upgrade-'))
  folder = join(root, 'source-control/operations')
  await mkdir(folder, { recursive: true })
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })

it('adopts a verified completion from a previous host for the same pending request', async () => {
  const completed = receipt(true)
  await interruptedAndRetried(receipt(false), completed)
  for (let restart = 0; restart < 2; restart++) {
    const store = new ScStore(root)
    expect(await store.list(repositoryId)).toEqual([completed])
    expect(await store.unresolved(completed.commonDir)).toBe(false)
    expect(store.isPreparedWorktree(plan.cwd)).toBe(true)
  }
})

it.each(['request', 'plan', 'cancelled', 'other project'])('keeps a %s conflict local and never replays it', async change => {
  const pending = receipt(false)
  const completed = receipt(true)
  if (change === 'request') completed.requestHash = '9'.repeat(64)
  if (change === 'plan') pending.intent.workspace!.plan.branchRef = 'refs/heads/other'
  if (change === 'cancelled') {
    delete pending.intent.workspace!.creationPending
    pending.intent.workspace!.cancelled = true
    pending.operation.status = 'unknown'
  }
  if (change === 'other project') {
    completed.operation.repositoryId = '6'.repeat(64)
    completed.commonDir = '/different/.git'
  }
  const { left, right } = await interruptedAndRetried(pending, completed)
  const store = new ScStore(root)
  expect(await store.unresolved('/unrelated/.git')).toBe(false)
  expect(await store.unresolved(pending.commonDir)).toBe(true)
  expect(await store.unresolved(completed.commonDir)).toBe(true)
  expect(store.isPreparedWorktree(plan.cwd)).toBe(false)
  await expect(store.get(ref.operationId)).rejects.toThrow('冲突')
  await expect(store.save(completed)).rejects.toThrow('冲突')
  expect((await store.list(repositoryId))[0].operation.status).toBe('unknown')
  expect(await store.journalConflict(ref, true)).toMatchObject({ status: 'unknown', acknowledged: true })
  const restarted = new ScStore(root)
  expect(await restarted.unresolved(pending.commonDir)).toBe(false)
  if (change === 'other project') expect(await restarted.unresolved(completed.commonDir)).toBe(true)
  expect(JSON.parse(await readFile(left, 'utf8'))).toEqual(pending)
  expect(JSON.parse(await readFile(right, 'utf8'))).toEqual(completed)
  await expect(restarted.get(ref.operationId)).rejects.toThrow('冲突')
})
