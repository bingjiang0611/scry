import { describe, expect, it } from 'vitest'
import type { ProjectMeta } from '../../preload'
import { hostQueueSessionIdentity } from './host-queue-identity'

const session = (over: Record<string, unknown>): never => over as never

function project(cwd: string, sessions: unknown[]): ProjectMeta {
  return { cwd, name: cwd.split('/').pop() ?? cwd, mtime: 1, sessions: sessions as never }
}

describe('hostQueueSessionIdentity', () => {
  it('asks with the session Provider, not the Provider selected in the composer', () => {
    const projects = [project('/work', [session({
      sessionId: 'thread-1', externalSessionId: 'thread-1', providerId: 'codex', cwd: '/work', mtime: 2, preview: 'hi', count: 1
    })])]
    expect(hostQueueSessionIdentity({
      sessionId: 'thread-1',
      selectedProviderId: 'pi',
      selectedCwd: '/work',
      projects
    })).toEqual({ providerId: 'codex', cwd: '/work' })
  })

  it('keeps the profile the session ran with', () => {
    const projects = [project('/work', [session({
      sessionId: 'thread-2', externalSessionId: 'thread-2', providerId: 'pi', agentProfileId: 'pi:alpha',
      cwd: '/work', mtime: 2, preview: 'hi', count: 1
    })])]
    expect(hostQueueSessionIdentity({
      sessionId: 'thread-2',
      selectedProviderId: 'codex',
      selectedCwd: '/work',
      projects
    })).toEqual({ providerId: 'pi', agentProfileId: 'pi:alpha', cwd: '/work' })
  })

  it('uses the cwd the session was recorded with when the workspace changed since', () => {
    const projects = [project('/work/sub', [session({
      sessionId: 'thread-3', externalSessionId: 'thread-3', providerId: 'codex', cwd: '/work/sub', mtime: 2, preview: 'hi', count: 1
    })])]
    expect(hostQueueSessionIdentity({
      sessionId: 'thread-3',
      selectedProviderId: 'codex',
      selectedCwd: '/other',
      projects
    })).toEqual({ providerId: 'codex', cwd: '/work/sub' })
  })

  // Two Agents can share one native session id: the App keeps their rows apart, and the only thing
  // that says which one the user is looking at is the row that was picked.
  it('picks the row the user picked when two Agents share one native session id', () => {
    const projects = [project('/work', [
      session({
        sessionId: 'shared', externalSessionId: 'shared', providerId: 'pi', agentProfileId: 'pi:bbbbbbbbbbbbbbbb',
        cwd: '/work', mtime: 5, preview: 'other agent', count: 1
      }),
      session({
        sessionId: 'shared', externalSessionId: 'shared', providerId: 'pi', agentProfileId: 'pi:aaaaaaaaaaaaaaaa',
        cwd: '/work', mtime: 2, preview: 'this agent', count: 1
      })
    ])]
    expect(hostQueueSessionIdentity({
      sessionId: 'shared',
      selectedProviderId: 'pi',
      selectedProfileId: 'pi:aaaaaaaaaaaaaaaa',
      selectedCwd: '/work',
      projects
    })).toEqual({ providerId: 'pi', agentProfileId: 'pi:aaaaaaaaaaaaaaaa', cwd: '/work' })
  })

  // The renderer's cwd is the project root while a session can run in a worktree, so the picked row's
  // own cwd may differ from it. The profile is what tells the two Agents apart.
  it('prefers the picked profile even when the picked row runs in another cwd', () => {
    const projects = [project('/work', [
      session({
        sessionId: 'shared-wt', externalSessionId: 'shared-wt', providerId: 'pi', agentProfileId: 'pi:bbbbbbbbbbbbbbbb',
        mtime: 6, preview: 'other agent', count: 1
      }),
      session({
        sessionId: 'shared-wt', externalSessionId: 'shared-wt', providerId: 'pi', agentProfileId: 'pi:aaaaaaaaaaaaaaaa',
        cwd: '/work/wt', mtime: 3, preview: 'this agent', count: 1
      })
    ])]
    expect(hostQueueSessionIdentity({
      sessionId: 'shared-wt',
      selectedProviderId: 'pi',
      selectedProfileId: 'pi:aaaaaaaaaaaaaaaa',
      selectedCwd: '/work',
      projects
    })).toEqual({ providerId: 'pi', agentProfileId: 'pi:aaaaaaaaaaaaaaaa', cwd: '/work/wt' })
  })

  it('falls back to the current selection while a brand new session has no record yet', () => {
    expect(hostQueueSessionIdentity({
      sessionId: 'thread-new',
      selectedProviderId: 'pi',
      selectedProfileId: 'pi:alpha',
      selectedCwd: '/work',
      projects: []
    })).toEqual({ providerId: 'pi', agentProfileId: 'pi:alpha', cwd: '/work' })
  })
})
