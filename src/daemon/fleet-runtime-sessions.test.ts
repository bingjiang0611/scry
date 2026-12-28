import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { SessionProjectionRow } from '../host-runtime/orchestration/types'
import { listFleetScheduleSessions, type FleetScheduleSessionEntry } from './fleet-runtime-sessions'

function entry(sessionKey: string, cwd: string | null, machineId = 'host'): FleetScheduleSessionEntry {
  return {
    sessionKey, cwd, machineId, scheduleId: 'plan', runId: 'run', activeRunId: 'old', title: null,
    provider: 'claude', lastRunOutcome: null, pendingQuestions: 0, revSeq: 0, ts: 1
  }
}

function listed(cwd: string, entries: FleetScheduleSessionEntry[], projections = entries) {
  const getSession = (sessionKey: string): SessionProjectionRow | undefined => {
    const current = projections.find(item => item.sessionKey === sessionKey && item.machineId === 'host')
    if (!current) return
    return { ...current, profile: null, activeRunId: null, lastRunId: 'old', lastRunOutcome: null,
      conversationId: null, archivedAt: null, pinnedAt: null, legacy: false, catalog: null, lineage: null,
      parentSessionKey: null, rootSessionKey: null, createdBy: null }
  }
  return listFleetScheduleSessions({ op: 'session.list', cwd }, entries, { getSession }, 'host').sessions
}

describe('scheduled session directory filters', () => {
  it('matches existing local aliases, rejects escapes and keeps valid history when a directory disappears', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'scry-fleet-list-')))
    try {
      const work = join(base, 'work')
      const alias = join(base, 'alias')
      const outside = join(base, 'outside')
      const sub = join(work, 'sub')
      mkdirSync(sub, { recursive: true })
      mkdirSync(join(outside, 'deep'), { recursive: true })
      symlinkSync(work, alias, 'junction')
      symlinkSync(join(outside, 'deep'), join(work, 'escape'), 'junction')
      symlinkSync(join(base, 'missing'), join(work, 'dangling'), 'junction')
      writeFileSync(join(work, 'file'), 'fixture')
      const rows = [
        entry('root', work), entry('sub', sub), entry('removed', join(work, 'gone', 'history')),
        entry('dot-name', join(work, '..notes')), entry('sibling', work + '-other'),
        entry('escape', join(work, 'escape')), entry('past-escape', join(work, 'escape', 'gone')),
        entry('dangling', join(work, 'dangling')), entry('file', join(work, 'file')),
        entry('parent', [work, '..', 'outside'].join(sep)),
        entry('symlink-parent', [work, 'escape', '..'].join(sep)),
        entry('invalid', work + sep + 'bad\0name')
      ]
      for (const root of [work, alias + sep, [work, 'sub', '..'].join(sep)]) {
        expect(listed(root, rows).map(row => row.sessionKey)).toEqual(['dot-name', 'removed', 'root', 'sub'])
      }
      expect(listed(join(alias, 'gone'), rows)).toMatchObject([{ sessionKey: 'removed', cwd: join(work, 'gone', 'history') }])
      expect(listed(outside, [entry('through-alias', join(work, 'escape'))])).toHaveLength(1)
      // A same-spelled directory on a peer need not have the host's symlink.
      expect(listed(work, [entry('peer', join(work, 'escape'), 'other')])).toMatchObject([
        { sessionKey: 'peer', activeRunId: 'old', machineId: 'other' }
      ])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })

  it('uses the host projection for local rows and rejects relative or unavailable roots', () => {
    const local = entry('local', '/repo')
    expect(listed('/repo', [local], [entry('local', '/elsewhere')])).toEqual([])
    expect(listed('/repo', [local], [entry('local', null)])).toEqual([])
    expect(listed('/repo', [entry('remote', null, 'peer')])).toEqual([])
    expect(listed('relative', [entry('relative', 'relative/sub')])).toEqual([])
  })

  it('compares peer paths in their own path format without requiring local filesystem entries', () => {
    const remote = (path: string) => entry(path, path, 'peer')
    const paths = ['/repo/sub', '/repo/../outside', '/repo-sibling', '/repo/sub/../ok']
    expect(listed('/repo', paths.map(remote)).map(row => row.cwd)).toEqual(['/repo/sub', '/repo/sub/../ok'])
    for (const [base, child, outside] of [
      ['C:\\Work', 'c:\\work\\sub', 'C:\\Work\\..\\other'],
      ['\\\\server\\share\\work', '\\\\server\\share\\work\\sub', '\\\\server\\share\\other']
    ]) {
      expect(listed(base, [remote(child), remote(outside), remote('D:\\Work\\sub')])).toMatchObject([{ cwd: child }])
    }
  })
})
