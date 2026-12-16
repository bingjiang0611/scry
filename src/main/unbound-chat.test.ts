import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createUnboundChatDirectory, isUnboundChatDirectory } from './unbound-chat'

const tempDir = (): string => realpathSync(mkdtempSync(join(tmpdir(), 'scry-unbound-')))

describe('unbound chat directories', () => {
  it('creates one private real directory per conversation', () => {
    const userDataDir = tempDir()
    try {
      mkdirSync(join(userDataDir, 'projects'))
      const first = createUnboundChatDirectory(userDataDir)
      const second = createUnboundChatDirectory(userDataDir)
      expect(first).not.toBe(second)
      expect(first).toBe(realpathSync(first))
      expect(lstatSync(first).mode & 0o777).toBe(0o700)
      expect(lstatSync(join(userDataDir, 'unbound-chats')).mode & 0o777).toBe(0o700)
      expect(isUnboundChatDirectory(userDataDir, first)).toBe(true)
      expect(isUnboundChatDirectory(userDataDir, second)).toBe(true)
    } finally {
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })

  it('accepts only the exact generated directory, never sentinels, aliases or nested paths', () => {
    const userDataDir = tempDir()
    const outside = tempDir()
    try {
      const directory = createUnboundChatDirectory(userDataDir)
      const root = join(userDataDir, 'unbound-chats')
      const alias = join(outside, 'alias')
      symlinkSync(directory, alias)
      mkdirSync(join(directory, 'nested'))
      expect(isUnboundChatDirectory(userDataDir, 'scry:unbound')).toBe(false)
      expect(isUnboundChatDirectory(userDataDir, alias)).toBe(false)
      expect(isUnboundChatDirectory(userDataDir, join(directory, 'nested'))).toBe(false)
      expect(isUnboundChatDirectory(userDataDir, userDataDir)).toBe(false)
      expect(isUnboundChatDirectory(userDataDir, root)).toBe(false)
      expect(isUnboundChatDirectory(userDataDir, join(root, '00000000-0000-4000-8000-000000000000'))).toBe(false)
      expect(isUnboundChatDirectory(outside, directory)).toBe(false)
    } finally {
      rmSync(userDataDir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('refuses to allocate through a symlinked private root', () => {
    const userDataDir = tempDir()
    const outside = tempDir()
    try {
      symlinkSync(outside, join(userDataDir, 'unbound-chats'))
      expect(() => createUnboundChatDirectory(userDataDir)).toThrow('专用对话目录无效')
      expect(isUnboundChatDirectory(userDataDir, outside)).toBe(false)
    } finally {
      rmSync(userDataDir, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
