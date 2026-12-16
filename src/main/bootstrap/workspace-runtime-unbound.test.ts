import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createUnboundChatDirectory } from '../unbound-chat'
import { createWorkspaceRuntime } from './workspace-runtime'

describe('workspace runtime for unbound chats', () => {
  it('authorizes the exact generated directory without recording a project or remote root', () => {
    const userDataDir = realpathSync(mkdtempSync(join(tmpdir(), 'scry-unbound-runtime-')))
    const projectDir = join(userDataDir, 'project')
    try {
      mkdirSync(projectDir)
      const unbound = createUnboundChatDirectory(userDataDir)
      const runtime = createWorkspaceRuntime({ appUserDataDir: userDataDir, loadSessions: () => [{ cwd: unbound }] })
      expect(runtime.resolveKnownProjectDirectory(unbound)).toBe(unbound)
      expect(runtime.remoteProjectRoots()).toEqual([])
      runtime.rememberProject(unbound)
      expect(runtime.recentStore().load()).toEqual([])
      expect(runtime.projectStore().load()).toEqual([])
      expect(() => runtime.resolveKnownProjectDirectory(projectDir)).toThrow('尚未')
      runtime.rememberProject(projectDir)
      expect(runtime.resolveKnownProjectDirectory(projectDir)).toBe(projectDir)
      renameSync(unbound, unbound + '-moved')
      symlinkSync(projectDir, unbound)
      expect(() => runtime.resolveKnownProjectDirectory(unbound)).toThrow('专用对话目录无效')
    } finally {
      rmSync(userDataDir, { recursive: true, force: true })
    }
  })
})
