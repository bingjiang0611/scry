import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import { dirname } from 'node:path'
import type { WorkspaceDependencyReason } from '../../shared/workspace-selection-input'
import { UnsafeDependencyTreeError } from './dependency-tree'

export const depName = /^(?:@[a-zA-Z0-9_~-][\w.~-]*\/)?[a-zA-Z0-9_~-][\w.~-]*$/

export class DependencySkip extends Error {
  constructor(readonly reason: WorkspaceDependencyReason) { super(reason) }
}

export const missing = (error: unknown): boolean => !!error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT'

export async function localBytes(path: string, limit: number): Promise<Buffer | undefined> {
  try {
    if (await realpath(dirname(path)) !== dirname(path)) throw new UnsafeDependencyTreeError()
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      if (!info.isFile() || info.size > limit) throw new UnsafeDependencyTreeError()
      const bytes = Buffer.alloc(info.size + 1)
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null)
        if (!bytesRead) break
        offset += bytesRead
      }
      if (offset !== info.size) throw new DependencySkip('mismatch')
      return bytes.subarray(0, offset)
    } finally { await handle.close() }
  } catch (error) {
    if (missing(error)) return undefined
    if (error instanceof Error && 'code' in error && error.code === 'ELOOP') throw new UnsafeDependencyTreeError()
    throw error
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DependencySkip('mismatch')
  return value as Record<string, unknown>
}

export function parse(bytes: Buffer): Record<string, unknown> {
  try { return record(JSON.parse(bytes.toString('utf8'))) } catch { throw new DependencySkip('mismatch') }
}
