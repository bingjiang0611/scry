import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  FLEET_MAX_PROMPT_BYTES,
  FLEET_MIN_INTERVAL_MS,
  FLEET_SESSION_MAX_MESSAGE_BYTES,
  parseFleetRequest,
  type FleetPort,
  type FleetRequest,
  type FleetResult,
  type Schedule,
  type ScheduleDraft,
  type ScheduleRun
} from './fleet'
import type { SessionMessageResult } from './session-messaging'

function draft(overrides: Partial<ScheduleDraft> = {}): ScheduleDraft {
  return {
    name: 'Nightly review',
    prompt: 'Review the repository and report regressions.',
    trigger: { kind: 'cron', expression: '0 3 * * *', timezone: 'Asia/Shanghai' },
    workspace: {
      kind: 'git_repo',
      repository: 'github.com/acme/scry',
      branch: 'main',
      paths: { mac1: '/Users/me/scry' }
    },
    placement: { mode: 'fixed', machineIds: ['mac1', 'mac2', 'mac3'] },
    strict: true,
    models: {
      preferred: { provider: 'claude', model: 'claude-sonnet-4-5', effort: 'high' },
      fallbacks: [{ provider: 'codex', model: 'gpt-5-codex' }]
    },
    notification: { policy: 'failure', channels: ['desktop', 'iphone', 'center'] },
    overlap: 'queue_once',
    dependsOn: ['schedule-1'],
    ...overrides
  }
}

function createRequest(value: unknown): FleetRequest {
  return parseFleetRequest(value)
}

describe('schedule requests', () => {
  it('parses a complete schedule draft with models, placement and notification', () => {
    const parsed = parseFleetRequest({
      op: 'schedule.create',
      clientRequestId: 'req-1',
      draft: draft()
    })
    expect(parsed).toEqual({ op: 'schedule.create', clientRequestId: 'req-1', draft: draft() })
  })

  it('fills documented defaults for omitted optional draft fields', () => {
    const parsed = createRequest({
      op: 'schedule.create',
      clientRequestId: 'req-1',
      draft: {
        name: 'Hourly',
        prompt: 'Summarize failures',
        trigger: { kind: 'interval', everyMs: 3_600_000, anchorAt: 1_700_000_000_000 },
        workspace: { kind: 'machine_paths', paths: { mac1: '/work/scry', mac2: '/src/scry' } },
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4-5' } }
      }
    })
    expect(parsed).toMatchObject({
      op: 'schedule.create',
      draft: {
        placement: { mode: 'auto' },
        strict: false,
        notification: { policy: 'failure', channels: ['center'] },
        overlap: 'skip',
        dependsOn: [],
        models: { preferred: { provider: 'claude', model: 'claude-sonnet-4-5' }, fallbacks: [] }
      }
    })
  })

  it('accepts once, interval and cron triggers and rejects invalid triggers', () => {
    const once = draft({ trigger: { kind: 'once', at: 1_700_000_000_000 } })
    expect(createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: once })).toMatchObject({
      draft: { trigger: { kind: 'once', at: 1_700_000_000_000 } }
    })
    const cron = draft({ trigger: { kind: 'cron', expression: '*/5 * * * *', timezone: 'UTC' } })
    expect(createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: cron })).toMatchObject({
      draft: { trigger: { kind: 'cron', expression: '*/5 * * * *', timezone: 'UTC' } }
    })
    const fastest = draft({ trigger: { kind: 'interval', everyMs: FLEET_MIN_INTERVAL_MS, anchorAt: 0 } })
    expect(createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: fastest })).toMatchObject({
      draft: { trigger: { kind: 'interval', everyMs: FLEET_MIN_INTERVAL_MS, anchorAt: 0 } }
    })
    for (const everyMs of [0, 1, FLEET_MIN_INTERVAL_MS - 1]) {
      expect(() =>
        createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ trigger: { kind: 'interval', everyMs, anchorAt: 0 } }) })
      ).toThrow('trigger.everyMs')
    }
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ trigger: { kind: 'cron', expression: '0 3 * *', timezone: 'UTC' } }) })
    ).toThrow('exactly 5 fields')
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ trigger: { kind: 'cron', expression: '0 0 3 * * *', timezone: 'UTC' } }) })
    ).toThrow('exactly 5 fields')
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ trigger: { kind: 'cron', expression: '0 3 * * *', timezone: 'Mars/Olympus' } }) })
    ).toThrow('timezone')
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ trigger: { kind: 'once', at: 9_000_000_000_000_000 } }) })
    ).toThrow('Invalid schedule trigger')
    const normalized = createRequest({
      op: 'schedule.create',
      clientRequestId: 'r',
      draft: draft({ trigger: { kind: 'cron', expression: '  0   3 * * 1-5 ', timezone: 'Asia/Shanghai' } })
    })
    expect(normalized).toMatchObject({ draft: { trigger: { kind: 'cron', expression: '0 3 * * 1-5', timezone: 'Asia/Shanghai' } } })
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ trigger: { kind: 'once', at: 1, extra: true } as never }) })
    ).toThrow('unknown field')
  })

  it('validates workspaces, placement, notification and dependency fields', () => {
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ workspace: { kind: 'machine_paths', paths: {} } }) })
    ).toThrow('workspace.paths')
    expect(() =>
      createRequest({
        op: 'schedule.create',
        clientRequestId: 'r',
        draft: draft({ placement: { mode: 'fixed', machineIds: ['mac1', 'mac1'] } })
      })
    ).toThrow('placement.machineIds')
    expect(() =>
      createRequest({
        op: 'schedule.create',
        clientRequestId: 'r',
        draft: draft({ placement: { mode: 'fixed', machineIds: ['mac1'], strict: true } as never })
      })
    ).toThrow('unknown field')
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ strict: 'yes' as never }) })
    ).toThrow('draft.strict')
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ notification: { policy: 'never', channels: ['center'] } }) })
    ).toThrow('notification.channels')
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ notification: { policy: 'always', channels: [] } }) })
    ).toThrow('notification.channels')
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ notification: { policy: 'agent', channels: ['watch'] as never } }) })
    ).toThrow('notification.channels')
    expect(() => createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ dependsOn: ['a', 'a'] }) })).toThrow('dependsOn')
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ dependsOn: Array.from({ length: 33 }, (_, i) => `s${i}`) }) })
    ).toThrow('dependsOn')
  })

  it('keeps every valid machine id in path mappings, including prototype-named keys', () => {
    const raw = JSON.parse(JSON.stringify({
      op: 'schedule.create',
      clientRequestId: 'r',
      draft: draft({ workspace: { kind: 'machine_paths', paths: { mac1: '/work/scry' } } })
    })) as { draft: { workspace: { kind: string; paths: Record<string, string> } } }
    raw.draft.workspace.paths = JSON.parse(
      '{"__proto__":"/proto","constructor":"/ctor","toString":"/string","mac1":"/work/scry"}'
    ) as Record<string, string>
    const parsed = createRequest(raw)
    if (parsed.op !== 'schedule.create' || parsed.draft.workspace.kind !== 'machine_paths') {
      throw new Error('unexpected parsed request')
    }
    const paths = parsed.draft.workspace.paths
    expect(Object.getPrototypeOf(paths)).toBeNull()
    expect(Object.keys(paths).sort()).toEqual(['__proto__', 'constructor', 'mac1', 'toString'])
    expect(Object.prototype.hasOwnProperty.call(paths, '__proto__')).toBe(true)
    expect(paths['__proto__']).toBe('/proto')
    expect(paths.constructor).toBe('/ctor')
    expect(paths.toString).toBe('/string')
    expect(paths.mac1).toBe('/work/scry')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })

  it('validates prompts, model plans and client request ids', () => {
    expect(() => createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ prompt: '   ' }) })).toThrow('prompt')
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ prompt: 'a'.repeat(FLEET_MAX_PROMPT_BYTES + 1) }) })
    ).toThrow('prompt')
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ prompt: '好'.repeat(Math.ceil(FLEET_MAX_PROMPT_BYTES / 3) + 1) }) })
    ).toThrow('prompt')
    expect(() =>
      createRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft({ models: { preferred: { provider: 'unknown', model: 'm' } as never, fallbacks: [] } }) })
    ).toThrow('models.preferred.provider')
    expect(() =>
      createRequest({
        op: 'schedule.create',
        clientRequestId: 'r',
        draft: draft({
          models: {
            preferred: { provider: 'claude', model: 'm' },
            fallbacks: Array.from({ length: 8 }, () => ({ provider: 'codex' as const, model: 'm' }))
          }
        })
      })
    ).toThrow('models.fallbacks')
    expect(() => createRequest({ op: 'schedule.create', clientRequestId: 'x'.repeat(201), draft: draft() })).toThrow('clientRequestId')
  })

  it('parses update, delete, run, list, history and stop requests', () => {
    const updated = parseFleetRequest({
      op: 'schedule.update',
      scheduleId: 'schedule-1',
      revision: 3,
      patch: { trigger: { kind: 'once', at: 10 }, overlap: 'skip', state: 'paused', strict: true },
      clientRequestId: 'req-2'
    })
    expect(updated).toEqual({
      op: 'schedule.update',
      scheduleId: 'schedule-1',
      revision: 3,
      patch: { trigger: { kind: 'once', at: 10 }, overlap: 'skip', state: 'paused', strict: true },
      clientRequestId: 'req-2'
    })
    expect(() =>
      parseFleetRequest({ op: 'schedule.update', scheduleId: 's', revision: 1, patch: { state: 'completed' }, clientRequestId: 'r' })
    ).toThrow('patch.state')
    expect(parseFleetRequest({
      op: 'schedule.update',
      scheduleId: 's',
      revision: 1,
      patch: { trigger: { kind: 'interval', everyMs: FLEET_MIN_INTERVAL_MS, anchorAt: 0 } },
      clientRequestId: 'r'
    })).toMatchObject({ patch: { trigger: { kind: 'interval', everyMs: FLEET_MIN_INTERVAL_MS, anchorAt: 0 } } })
    for (const everyMs of [1, FLEET_MIN_INTERVAL_MS - 1]) {
      expect(() =>
        parseFleetRequest({ op: 'schedule.update', scheduleId: 's', revision: 1, patch: { trigger: { kind: 'interval', everyMs, anchorAt: 0 } }, clientRequestId: 'r' })
      ).toThrow('trigger.everyMs')
    }
    expect(() => parseFleetRequest({ op: 'schedule.update', scheduleId: 's', revision: 1, patch: {}, clientRequestId: 'r' })).toThrow('patch')
    expect(() =>
      parseFleetRequest({ op: 'schedule.update', scheduleId: 's', revision: 1, patch: { dependsOn: ['s'] }, clientRequestId: 'r' })
    ).toThrow('dependsOn')
    expect(() =>
      parseFleetRequest({ op: 'schedule.update', scheduleId: 's', revision: 1, patch: { name: 'x' }, clientRequestId: 'r', origin: {} })
    ).toThrow('unknown field')
    expect(parseFleetRequest({ op: 'schedule.delete', scheduleId: 's', revision: 2, clientRequestId: 'r' })).toEqual({
      op: 'schedule.delete',
      scheduleId: 's',
      revision: 2,
      clientRequestId: 'r'
    })
    expect(parseFleetRequest({ op: 'schedule.run', scheduleId: 's', clientRequestId: 'r' })).toEqual({
      op: 'schedule.run',
      scheduleId: 's',
      clientRequestId: 'r'
    })
    expect(parseFleetRequest({ op: 'schedule.list' })).toEqual({ op: 'schedule.list', limit: 50 })
    expect(parseFleetRequest({ op: 'schedule.list', state: 'all', cursor: 'c1', limit: 10 })).toEqual({
      op: 'schedule.list',
      state: 'all',
      cursor: 'c1',
      limit: 10
    })
    expect(parseFleetRequest({ op: 'schedule.list', state: 'completed' })).toEqual({
      op: 'schedule.list',
      state: 'completed',
      limit: 50
    })
    expect(() => parseFleetRequest({ op: 'schedule.list', limit: 0 })).toThrow('limit')
    expect(() => parseFleetRequest({ op: 'schedule.list', state: 'archived' })).toThrow('state')
    expect(
      parseFleetRequest({ op: 'schedule.history', scheduleId: 's', status: ['failed', 'unknown'], from: 10, to: 20, limit: 25 })
    ).toEqual({ op: 'schedule.history', scheduleId: 's', status: ['failed', 'unknown'], from: 10, to: 20, limit: 25 })
    expect(() => parseFleetRequest({ op: 'schedule.history', scheduleId: 's', from: 20, to: 10 })).toThrow('from')
    expect(() => parseFleetRequest({ op: 'schedule.history', scheduleId: 's', status: ['failed', 'failed'] })).toThrow('status')
    expect(() => parseFleetRequest({ op: 'schedule.history', scheduleId: 's', status: ['done'] })).toThrow('status')
    expect(parseFleetRequest({ op: 'schedule.stop', scheduleId: 's', runId: 'run-1', reason: 'cancel', clientRequestId: 'r' })).toEqual({
      op: 'schedule.stop',
      scheduleId: 's',
      runId: 'run-1',
      reason: 'cancel',
      clientRequestId: 'r'
    })
    expect(() => parseFleetRequest({ op: 'schedule.stop', scheduleId: 's', runId: 'run-1', clientRequestId: 'r', caller: {} })).toThrow(
      'unknown field'
    )
  })
})

describe('machine requests', () => {
  it('parses machine read requests with bounded options', () => {
    expect(parseFleetRequest({ op: 'machine.list' })).toEqual({ op: 'machine.list' })
    expect(parseFleetRequest({ op: 'machine.status', machineId: 'mac1' })).toEqual({ op: 'machine.status', machineId: 'mac1' })
    expect(parseFleetRequest({ op: 'machine.workspaces', machineId: 'mac1', refresh: true, limit: 20 })).toEqual({
      op: 'machine.workspaces',
      machineId: 'mac1',
      refresh: true,
      limit: 20
    })
    expect(parseFleetRequest({ op: 'machine.providers', machineId: 'mac1', refresh: false })).toEqual({
      op: 'machine.providers',
      machineId: 'mac1',
      refresh: false
    })
    expect(() => parseFleetRequest({ op: 'machine.workspaces', machineId: 'mac1', limit: 101 })).toThrow('limit')
    expect(() => parseFleetRequest({ op: 'machine.status' })).toThrow('machineId')
    expect(() => parseFleetRequest({ op: 'machine.list', actor: { surface: 'desktop' } })).toThrow('unknown field')
  })

  it('parses machine selection with placement and workspace constraints', () => {
    expect(
      parseFleetRequest({
        op: 'machine.select',
        placement: { mode: 'prefer', machineIds: ['mac2', 'mac1'] },
        workspace: { kind: 'git_repo', repository: 'github.com/acme/scry' },
        models: { preferred: { provider: 'codex', model: 'gpt-5-codex' }, fallbacks: [] }
      })
    ).toEqual({
      op: 'machine.select',
      placement: { mode: 'prefer', machineIds: ['mac2', 'mac1'] },
      workspace: { kind: 'git_repo', repository: 'github.com/acme/scry' },
      models: { preferred: { provider: 'codex', model: 'gpt-5-codex' }, fallbacks: [] }
    })
    expect(parseFleetRequest({ op: 'machine.select', placement: { mode: 'fixed', machineIds: ['mac1'] } })).toEqual({
      op: 'machine.select',
      placement: { mode: 'fixed', machineIds: ['mac1'] }
    })
    expect(() => parseFleetRequest({ op: 'machine.select', placement: { mode: 'fixed', machineIds: [] } })).toThrow('placement.machineIds')
    expect(() => parseFleetRequest({ op: 'machine.select', placement: { mode: 'nearest' } })).toThrow('placement.mode')
  })
})

describe('session requests', () => {
  it('parses session.create with a path or git repository', () => {
    const parsed = parseFleetRequest({
      op: 'session.create',
      clientRequestId: 'req-s',
      machineId: 'mac1',
      workspace: { kind: 'path', path: '/work/scry', branch: 'feature' },
      model: { provider: 'claude', model: 'claude-sonnet-4-5', effort: 'high' },
      prompt: 'Inspect the failing tests.',
      title: 'Fleet check'
    })
    expect(parsed).toEqual({
      op: 'session.create',
      clientRequestId: 'req-s',
      machineId: 'mac1',
      workspace: { kind: 'path', path: '/work/scry', branch: 'feature' },
      model: { provider: 'claude', model: 'claude-sonnet-4-5', effort: 'high' },
      prompt: 'Inspect the failing tests.',
      title: 'Fleet check'
    })
    expect(
      parseFleetRequest({
        op: 'session.create',
        clientRequestId: 'req-s',
        machineId: 'mac1',
        workspace: { kind: 'git_repo', repository: 'github.com/acme/scry' },
        model: { provider: 'codex', model: 'gpt-5-codex' },
        prompt: 'Inspect the failing tests.'
      })
    ).toMatchObject({ workspace: { kind: 'git_repo' } })
    expect(() =>
      parseFleetRequest({
        op: 'session.create',
        clientRequestId: 'req-s',
        machineId: 'mac1',
        workspace: { kind: 'machine_paths', paths: { mac1: '/x' } },
        model: { provider: 'codex', model: 'gpt-5-codex' },
        prompt: 'Inspect the failing tests.'
      })
    ).toThrow('workspace.kind')
    expect(() =>
      parseFleetRequest({
        op: 'session.create',
        clientRequestId: 'req-s',
        machineId: 'mac1',
        workspace: { kind: 'path', path: '/x' },
        model: { provider: 'codex', model: 'gpt-5-codex' }
      })
    ).toThrow('prompt')
    expect(() =>
      parseFleetRequest({
        op: 'session.create',
        clientRequestId: 'req-s',
        machineId: 'mac1',
        workspace: { kind: 'path', path: '/x' },
        model: { provider: 'codex', model: 'gpt-5-codex' },
        prompt: 'Inspect the failing tests.',
        caller: { sessionKey: 'agent' }
      })
    ).toThrow('unknown field')
  })

  it('parses session.list with scry_session_list fields', () => {
    expect(parseFleetRequest({ op: 'session.list' })).toEqual({ op: 'session.list', limit: 20 })
    expect(
      parseFleetRequest({
        op: 'session.list',
        machineId: 'mac1',
        scope: 'workspace',
        cwd: '/work/scry',
        provider: 'claude',
        status: ['running', 'idle'],
        titleContains: 'review',
        cursor: 'c',
        limit: 10
      })
    ).toEqual({
      op: 'session.list',
      machineId: 'mac1',
      scope: 'workspace',
      cwd: '/work/scry',
      provider: 'claude',
      status: ['running', 'idle'],
      titleContains: 'review',
      cursor: 'c',
      limit: 10
    })
    expect(() => parseFleetRequest({ op: 'session.list', scope: 'machine' })).toThrow('scope')
    expect(() => parseFleetRequest({ op: 'session.list', status: Array.from({ length: 9 }, () => 'ok') })).toThrow('status')
    expect(() => parseFleetRequest({ op: 'session.list', limit: 101 })).toThrow('limit')
  })

  it('parses session.read pages and item continuations', () => {
    expect(
      parseFleetRequest({ op: 'session.read', sessionKey: 'sess-1', machineId: 'mac2', view: 'activity', afterSeq: 3, limit: 5, maxCharsPerItem: 100 })
    ).toEqual({
      op: 'session.read',
      sessionKey: 'sess-1',
      machineId: 'mac2',
      view: 'activity',
      afterSeq: 3,
      limit: 5,
      maxCharsPerItem: 100
    })
    expect(
      parseFleetRequest({ op: 'session.read', sessionKey: 'sess-1', itemId: 'sess-1:12', textOffset: 40 })
    ).toEqual({ op: 'session.read', sessionKey: 'sess-1', itemId: 'sess-1:12', textOffset: 40, limit: 20, maxCharsPerItem: 2000 })
    expect(() => parseFleetRequest({ op: 'session.read', sessionKey: 'sess-1', afterSeq: 1, beforeSeq: 2 })).toThrow('exclusive')
    expect(() => parseFleetRequest({ op: 'session.read', sessionKey: 'sess-1', itemId: 'other:1' })).toThrow('itemId')
    expect(() => parseFleetRequest({ op: 'session.read', sessionKey: 'sess-1', textOffset: 1 })).toThrow('textOffset')
    expect(() => parseFleetRequest({ op: 'session.read', sessionKey: 'sess-1', limit: 51 })).toThrow('limit')
    expect(() => parseFleetRequest({ op: 'session.read', sessionKey: 'sess-1', maxCharsPerItem: 8001 })).toThrow('maxCharsPerItem')
  })

  it('parses session.send compatible with scry_session_send', () => {
    expect(
      parseFleetRequest({
        op: 'session.send',
        sessionKey: 'sess-1',
        machineId: 'mac1',
        message: 'check the tests',
        mode: 'steer',
        clientRequestId: 'req-3'
      })
    ).toEqual({
      op: 'session.send',
      sessionKey: 'sess-1',
      machineId: 'mac1',
      message: 'check the tests',
      mode: 'steer',
      clientRequestId: 'req-3'
    })
    expect(() =>
      parseFleetRequest({ op: 'session.send', sessionKey: 'sess-1', message: 'x', clientRequestId: 'r', mode: 'broadcast' })
    ).toThrow('mode')
    expect(() =>
      parseFleetRequest({
        op: 'session.send',
        sessionKey: 'sess-1',
        message: '好'.repeat(Math.ceil(FLEET_SESSION_MAX_MESSAGE_BYTES / 3) + 1),
        clientRequestId: 'r'
      })
    ).toThrow('message')
    expect(() => parseFleetRequest({ op: 'session.send', sessionKey: 'sess-1', message: 'x' })).toThrow('clientRequestId')
  })

  it('parses session.wait and session.interrupt', () => {
    expect(parseFleetRequest({ op: 'session.wait', sessionKey: 'sess-1' })).toEqual({
      op: 'session.wait',
      sessionKey: 'sess-1',
      timeoutMs: 20_000
    })
    expect(
      parseFleetRequest({ op: 'session.wait', sessionKey: 'sess-1', machineId: 'mac3', runId: 'run-1', sinceSeq: 4, timeoutMs: 1000, until: 'session_idle' })
    ).toEqual({
      op: 'session.wait',
      sessionKey: 'sess-1',
      machineId: 'mac3',
      runId: 'run-1',
      sinceSeq: 4,
      timeoutMs: 1000,
      until: 'session_idle'
    })
    expect(() => parseFleetRequest({ op: 'session.wait', sessionKey: 'sess-1', timeoutMs: 25_001 })).toThrow('timeoutMs')
    expect(() => parseFleetRequest({ op: 'session.wait', sessionKey: 'sess-1', until: 'done' })).toThrow('until')
    expect(
      parseFleetRequest({ op: 'session.interrupt', sessionKey: 'sess-1', machineId: 'mac1', runId: 'run-1', scope: 'session', reason: 'stop' })
    ).toEqual({
      op: 'session.interrupt',
      sessionKey: 'sess-1',
      machineId: 'mac1',
      runId: 'run-1',
      scope: 'session',
      reason: 'stop'
    })
    expect(() => parseFleetRequest({ op: 'session.interrupt', sessionKey: 'sess-1', scope: 'workspace' })).toThrow('scope')
    expect(() =>
      parseFleetRequest({ op: 'session.interrupt', sessionKey: 'sess-1', reason: 'r'.repeat(501) })
    ).toThrow('reason')
  })
})

describe('notification requests', () => {
  it('parses notification.list and notification.read', () => {
    expect(parseFleetRequest({ op: 'notification.list' })).toEqual({ op: 'notification.list', limit: 50 })
    expect(parseFleetRequest({ op: 'notification.list', unreadOnly: true, since: 10, before: 20, cursor: 'n', limit: 5 })).toEqual({
      op: 'notification.list',
      unreadOnly: true,
      since: 10,
      before: 20,
      cursor: 'n',
      limit: 5
    })
    expect(() => parseFleetRequest({ op: 'notification.list', since: 20, before: 10 })).toThrow('before')
    expect(() => parseFleetRequest({ op: 'notification.list', limit: 101 })).toThrow('limit')
    expect(parseFleetRequest({ op: 'notification.read', ids: ['n1', 'n2'] })).toEqual({
      op: 'notification.read',
      ids: ['n1', 'n2']
    })
    expect(() => parseFleetRequest({ op: 'notification.read', ids: [] })).toThrow('ids')
    expect(() => parseFleetRequest({ op: 'notification.read', ids: ['n1', 'n1'] })).toThrow('ids')
    expect(() =>
      parseFleetRequest({ op: 'notification.read', ids: Array.from({ length: 101 }, (_, i) => `n${i}`) })
    ).toThrow('ids')
  })
})

describe('parseFleetRequest boundary', () => {
  it('rejects non-objects, missing ops, unknown ops and injected trust identity', () => {
    for (const value of [null, undefined, 'schedule.list', 1, []]) {
      expect(() => parseFleetRequest(value)).toThrow('request must be an object')
    }
    expect(() => parseFleetRequest({})).toThrow('op')
    expect(() => parseFleetRequest({ op: '' })).toThrow('op')
    expect(() => parseFleetRequest({ op: 'machine.delete' })).toThrow('unknown fleet op')
    expect(() =>
      parseFleetRequest({ op: 'schedule.create', clientRequestId: 'r', draft: draft(), trust: { owner: 'x' } })
    ).toThrow('unknown field')
    expect(() =>
      parseFleetRequest({ op: 'session.send', sessionKey: 'sess-1', message: 'x', clientRequestId: 'r', origin: { kind: 'agent' } })
    ).toThrow('unknown field')
  })
})

describe('FleetPort and FleetResult typing', () => {
  it('maps each request op to its result type', () => {
    expectTypeOf<FleetResult<{ op: 'schedule.get'; scheduleId: string }>>().toEqualTypeOf<{ schedule: Schedule }>()
    expectTypeOf<ScheduleRun['scheduleRevision']>().toEqualTypeOf<number | undefined>()
    expectTypeOf<Schedule['state']>().toEqualTypeOf<'active' | 'paused' | 'completed'>()
    expectTypeOf<FleetResult<Extract<FleetRequest, { op: 'session.send' }>>>().toEqualTypeOf<SessionMessageResult>()
    expectTypeOf<FleetResult<Extract<FleetRequest, { op: 'schedule.list' }>>>().toMatchTypeOf<{
      schedules: Schedule[]
      nextCursor: string | null
      total: number
    }>()
  })

  it('exposes one generic request method on FleetPort', async () => {
    const port: FleetPort = {
      async request<R extends FleetRequest>(request: R): Promise<FleetResult<R>> {
        if (request.op === 'machine.list') return { machines: [] } as unknown as FleetResult<R>
        throw new Error(`unhandled ${request.op}`)
      }
    }
    const result = await port.request({ op: 'machine.list' })
    expect(result).toEqual({ machines: [] })
  })
})
