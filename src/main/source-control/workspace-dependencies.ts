import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { DependencyChange } from '../../shared/worktree-tools'
import {
  parseWorkspaceDependencyResult, type WorkspaceDependencyResult, type WorkspaceDependencySettings
} from '../../shared/workspace-dependencies'
import { writeJsonAtomic } from '../../shared/turn-capture/io'
import { workspaceOperationIdPattern } from '../../shared/workspace-selection-input'
import { copyDependencyTree, inspectDependencyTree, removeDependencyTree, UnsafeDependencyTreeError } from './dependency-tree'
import { DependencySkip, localBytes, missing } from './dependency-files'
import { dependencyInputs, verifyInstallation, type DependencyInputs } from './dependency-inputs'
import { relocatePnpmCommands } from './dependency-pnpm-commands'
import {
  clearTemplates, collectTemplates, currentTemplate, dependencyCache, invalidateTemplate, reuseEnabled, saveTemplate, setReuse,
  settingsFor, touchTemplate, withDependencyCache, type DependencyCache
} from './dependency-cache'
import type { GitIdentity, ScGit } from './git'

interface Preparation {
  userData: string
  git: ScGit
  source: GitIdentity
  target: GitIdentity
  signal?: AbortSignal
  authorize: (cwd: string) => string
  parentId?: string
  beforePublish: () => void
}

function requireSource(args: Preparation, donor = args.source): void {
  args.signal?.throwIfAborted()
  if (args.authorize(args.source.root) !== args.source.root) throw new UnsafeDependencyTreeError()
  if (donor.id !== args.source.id && args.authorize(donor.root) !== donor.root) throw new UnsafeDependencyTreeError()
}

// A worktree created with reuse off has no installation of its own. Consider
// only its recorded primary checkout, never another worktree from Git's list.
async function installationSource(args: Preparation, directory: string): Promise<GitIdentity> {
  const { source, parentId } = args
  requireSource(args)
  if (!parentId || source.gitDir === source.commonDir || basename(source.commonDir) !== '.git') return source
  const installed = await lstat(join(source.root, directory)).catch(error => { if (!missing(error)) throw error })
  if (installed) return source
  const root = dirname(source.commonDir)
  if (args.authorize(root) !== root) throw new DependencySkip('not-installed')
  const primary = await args.git.identity(root)
  if (primary.id !== parentId || primary.root !== root || primary.gitDir !== source.commonDir ||
      primary.commonDir !== source.commonDir) throw new DependencySkip('not-installed')
  return primary
}

export async function readDependencySettings(userData: string, identity: GitIdentity): Promise<WorkspaceDependencySettings> {
  return settingsFor(await dependencyCache(userData, identity))
}

export async function configureDependencies(userData: string, identity: GitIdentity, request: DependencyChange) {
  const cache = await dependencyCache(userData, identity)
  return withDependencyCache(cache, async () => {
    if (request.action === 'clear') await clearTemplates(cache)
    else await setReuse(cache, request.enabled)
    return settingsFor(cache)
  })
}

class UnconfirmedPublication extends Error {
  constructor() { super('无法核实依赖目录状态，请先检查工作树') }
}

const pendingPath = (cache: DependencyCache, targetId: string) => join(cache.bucket, 'publish-' + targetId + '.json')

export async function confirmDependencyPublication(userData: string, source: GitIdentity, targetId: string): Promise<void> {
  // Once the workspace journal is durable it supersedes this recovery record.
  try {
    const cache = await dependencyCache(userData, source)
    if (await realpath(cache.bucket) !== cache.bucket) return
    await rm(pendingPath(cache, targetId), { force: true })
  } catch { /* A leftover record cannot trigger another publication. */ }
}

async function directoryId(path: string) {
  const info = await lstat(path, { bigint: true })
  if (!info.isDirectory()) throw new UnsafeDependencyTreeError()
  return String(info.dev) + '/' + String(info.ino)
}

async function verifyIgnored(git: ScGit, target: GitIdentity, name: string) {
  const exposed = await git.run(target.root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', name])
  if (exposed) throw new UnconfirmedPublication()
}

async function verifyPublishedInputs(
  git: ScGit, target: GitIdentity, receipt: { directory: string; id: string; key: string }
) {
  try {
    if (receipt.directory !== 'node_modules' && receipt.directory !== 'vendor') throw new UnconfirmedPublication()
    await verifyIgnored(git, target, receipt.directory)
    const inputs = await dependencyInputs(target.root)
    if (inputs.key !== receipt.key || inputs.directory !== receipt.directory ||
        await directoryId(join(target.root, inputs.directory)) !== receipt.id) throw new UnconfirmedPublication()
  } catch { throw new UnconfirmedPublication() }
}

export async function verifyDependencyPublication(git: ScGit, userData: string, target: GitIdentity) {
  // Renaming the verified stage exposes it to other writers. Require the
  // same on-disk contents as recovery before recording a successful reuse.
  const current = await inspectWorktreeDependencies(userData, target, git).catch(() => null)
  if (current?.status !== 'reused') throw new UnconfirmedPublication()
}

export async function inspectWorktreeDependencies(
  userData: string, target: GitIdentity, git: ScGit
): Promise<WorkspaceDependencyResult> {
  const cache = await dependencyCache(userData, target)
  const marker = await localBytes(pendingPath(cache, target.id), 4096)
  if (!marker) return { status: 'skipped', reason: 'unknown' }
  const saved = JSON.parse(marker.toString())
  const result = parseWorkspaceDependencyResult(saved?.result)
  if (result?.status !== 'reused' || !['node_modules', 'vendor'].includes(saved.directory)) throw new UnconfirmedPublication()
  const directory = join(target.root, saved.directory)
  const id = await directoryId(directory).catch(error => { if (!missing(error)) throw error })
  if (!id || (saved.reserved === id && !(await readdir(directory)).length)) return { status: 'skipped', reason: 'unknown' }
  if (saved.id !== id) throw new UnconfirmedPublication()
  const facts = await inspectDependencyTree(directory)
  if (saved.digest !== facts.digest || result.files !== facts.files || result.bytes !== facts.bytes)
    throw new UnconfirmedPublication()
  await verifyPublishedInputs(git, target, saved)
  return result
}

async function checkTarget(args: Preparation, input: DependencyInputs) {
  const { target, source, git, signal } = args
  signal?.throwIfAborted()
  const root = await realpath(args.userData)
  const bucket = createHash('sha256').update(source.commonDir).digest('hex')
  if (target.commonDir !== source.commonDir || !workspaceOperationIdPattern.test(basename(target.root)) ||
      dirname(target.root) !== join(root, 'worktrees', bucket) || await realpath(target.root) !== target.root ||
      (await git.identity(target.root)).id !== target.id || (await git.identity(source.root)).id !== source.id)
    throw new UnsafeDependencyTreeError()
  const path = join(target.root, input.directory)
  if (await lstat(path).catch(error => { if (!missing(error)) throw error })) throw new UnsafeDependencyTreeError()
  // Never turn an ordinary tracked path into a generated dependency tree.
  await git.run(target.root, ['check-ignore', '-q', '--', input.directory + '/'], true, 10_000, signal)
  if ((await dependencyInputs(target.root)).key !== input.key) throw new DependencySkip('mismatch')
  return path
}

async function publish(
  args: Preparation, cache: DependencyCache, input: DependencyInputs, copy: string,
  result: WorkspaceDependencyResult, digest: string, donor = args.source
) {
  const destination = await checkTarget(args, input)
  const marker = pendingPath(cache, args.target.id)
  const id = await directoryId(copy)
  requireSource(args, donor)
  args.beforePublish()
  // Reserve the name exclusively. Even an existing empty directory is not ours.
  await mkdir(destination, { mode: 0o700 })
  const reserved = await directoryId(destination)
  try {
    await writeJsonAtomic(marker, { result, id, reserved, digest, key: input.key, directory: input.directory }, { sync: true })
    if ((await directoryId(destination)) !== reserved) throw new UnconfirmedPublication()
    requireSource(args, donor)
    await rename(copy, destination)
  } catch (error) {
    try {
      if ((await directoryId(destination)) !== reserved) throw new UnconfirmedPublication()
      await rmdir(destination)
    } catch { throw new UnconfirmedPublication() }
    await rm(marker, { force: true })
    throw error
  }
  // After rename the user may already have written into the new tree. Keep it
  // and its receipt for inspection on any error. Only private stages are disposable.
  await verifyPublishedInputs(args.git, args.target, { directory: input.directory, id, key: input.key })
  return result
}

async function prepare(args: Preparation, cache: DependencyCache, input: DependencyInputs, stage: string) {
  const { signal } = args
  const copy = join(stage, input.directory)
  const template = await currentTemplate(cache)
  if (template?.key === input.key) {
    let verified = false
    try {
      await copyDependencyTree(join(cache.bucket, template.directory), copy, signal)
      const facts = await inspectDependencyTree(copy, signal)
      if (facts.digest !== template.digest || facts.bytes !== template.bytes || facts.files !== template.files)
        throw new DependencySkip('mismatch')
      if ((await verifyInstallation(copy, input)).length) throw new DependencySkip('mismatch')
      verified = true
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof DependencySkip || error instanceof UnsafeDependencyTreeError || missing(error))
        await invalidateTemplate(cache)
      await removeDependencyTree(copy)
    }
    if (verified) {
      const result = await publish(args, cache, input, copy, {
        status: 'reused', source: 'cache', files: template.files, bytes: template.bytes
      }, template.digest)
      await touchTemplate(cache, template).catch(() => undefined)
      return result
    }
  }

  const source = await installationSource(args, input.directory)
  const donor = join(source.root, input.directory)
  if ((await dependencyInputs(source.root)).key !== input.key) throw new DependencySkip('mismatch')
  const shims = await verifyInstallation(donor, input)
  await args.git.run(source.root, ['check-ignore', '-q', '--', input.directory + '/'], true, 10_000, signal)
  const original = await copyDependencyTree(donor, copy, signal, 'project')
  let facts = await inspectDependencyTree(copy, signal)
  // A simultaneous install can replace same-sized files without changing a
  // lock or version. Never publish a mixture of two installations.
  requireSource(args, source)
  if (facts.digest !== original || (await inspectDependencyTree(donor, signal)).digest !== original)
    throw new DependencySkip('mismatch')
  if (shims.length) {
    await relocatePnpmCommands(copy, shims)
    facts = await inspectDependencyTree(copy, signal)
  }
  if ((await verifyInstallation(copy, input)).length) throw new DependencySkip('mismatch')
  if ((await dependencyInputs(source.root)).key !== input.key) throw new DependencySkip('mismatch')
  const next = join(stage, 'next')
  try {
    await copyDependencyTree(copy, next, signal)
    requireSource(args, source)
    await saveTemplate(cache, next, { key: input.key, ...facts })
  } catch {
    signal?.throwIfAborted()
    // A cache write failure must not prevent use of the verified independent copy.
  }
  return publish(args, cache, input, copy, {
    status: 'reused', source: 'project', bytes: facts.bytes, files: facts.files
  }, facts.digest, source)
}

export async function prepareWorktreeDependencies(args: Preparation): Promise<WorkspaceDependencyResult> {
  const { signal, source, target, userData } = args
  let collector: DependencyCache | undefined
  try {
    signal?.throwIfAborted()
    const cache = await dependencyCache(userData, source)
    collector = cache
    if (!await reuseEnabled(cache)) throw new DependencySkip('disabled')
    const input = await dependencyInputs(target.root)
    await checkTarget(args, input)
    return await withDependencyCache(cache, async () => {
      const stage = await mkdtemp(join(cache.bucket, 'stage-'))
      try {
        return await prepare(args, cache, input, stage)
      } finally {
        await removeDependencyTree(stage).catch(() => undefined)
      }
    })
  } catch (error) {
    if (error instanceof UnconfirmedPublication) throw error
    signal?.throwIfAborted()
    return { status: 'skipped', reason: error instanceof DependencySkip ? error.reason
      : error instanceof UnsafeDependencyTreeError ? 'unsafe' : 'unavailable' }
  } finally {
    if (collector) await collectTemplates(collector).catch(() => undefined)
  }
}
