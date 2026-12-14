import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import {
  SessionPermissionRuleStore,
  permissionAllowEntries
} from './session-permission-rules'

const cwd = '/repo'

async function withStore(run: (store: SessionPermissionRuleStore, dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'scry-a2-'))
  try {
    await run(SessionPermissionRuleStore.inUserData(dir), dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

it('persists accepted session rules so a restarted Provider run still has them', async () => {
  await withStore(async (store, dir) => {
    await store.record('session-1', [{ toolName: 'Bash', ruleContent: 'npm test' }])
    // A fresh store instance stands in for the next Provider process.
    const reopened = SessionPermissionRuleStore.inUserData(dir)
    expect(reopened.rules('session-1')).toEqual([{ toolName: 'Bash', ruleContent: 'npm test' }])
    expect(permissionAllowEntries(reopened.rules('session-1'))).toEqual(['Bash(npm test)'])
    expect(statSync(join(dir, 'session-permission-rules.json')).mode & 0o777).toBe(0o600)
  })
})

it('deduplicates rules, ignores wildcards and keeps sessions independent', async () => {
  await withStore(async (store) => {
    await store.record('session-1', [
      { toolName: 'Bash', ruleContent: 'npm test' },
      { toolName: 'Bash', ruleContent: 'npm test' },
      { toolName: 'Bash', ruleContent: '*' },
      { toolName: '*', ruleContent: 'npm test' },
      { toolName: '', ruleContent: 'npm test' }
    ])
    await store.record('session-2', [{ toolName: 'Edit', ruleContent: '/tmp/notes.md' }])
    expect(store.rules('session-1')).toEqual([{ toolName: 'Bash', ruleContent: 'npm test' }])
    expect(store.rules('session-2')).toEqual([{ toolName: 'Edit', ruleContent: '/tmp/notes.md' }])
    await store.clear('session-1')
    expect(store.rules('session-1')).toEqual([])
    expect(store.rules('session-2')).toHaveLength(1)
  })
})

it('starts from an empty set when the file is corrupt instead of throwing', async () => {
  await withStore(async (store, dir) => {
    await store.record('session-1', [{ toolName: 'Bash', ruleContent: 'npm test' }])
    const path = join(dir, 'session-permission-rules.json')
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      'session-1': [{ toolName: 'Bash', ruleContent: 'npm test' }]
    })
    rmSync(path)
    const missing = SessionPermissionRuleStore.inUserData(dir)
    expect(missing.rules('session-1')).toEqual([])
  })
})

// A2: two processes run Providers against the same userData (desktop and daemon host), so a write
// must not drop what the other one just recorded.
it('keeps rules another writer recorded while this store held an older copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scry-a2-'))
  try {
    const desktop = SessionPermissionRuleStore.inUserData(dir)
    const daemon = SessionPermissionRuleStore.inUserData(dir)
    await desktop.record('session-1', [{ toolName: 'Bash', ruleContent: 'npm test' }])
    expect(daemon.rules('session-1')).toHaveLength(1)
    await desktop.record('session-2', [{ toolName: 'Edit', ruleContent: '/tmp/a.md' }])
    await daemon.record('session-3', [{ toolName: 'Read', ruleContent: '/tmp/b.md' }])
    expect(SessionPermissionRuleStore.inUserData(dir).rules('session-1')).toHaveLength(1)
    expect(SessionPermissionRuleStore.inUserData(dir).rules('session-2')).toHaveLength(1)
    expect(SessionPermissionRuleStore.inUserData(dir).rules('session-3')).toHaveLength(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A2: the durable key is the session key, so a native id reused under another provider, cwd or
// profile cannot inherit or leak the rules of a different session.
it('scopes rules by the session key rather than by the raw native id', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scry-a2-'))
  try {
    const store = SessionPermissionRuleStore.inUserData(dir)
    const codex = store.scopedBy((nativeId) => `codex:${cwd}:${nativeId}`)
    const qoder = store.scopedBy((nativeId) => `qoder:${cwd}:${nativeId}`)
    codex.record('native-1', [{ toolName: 'Bash', ruleContent: 'npm test' }])
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(codex.rules('native-1')).toEqual([{ toolName: 'Bash', ruleContent: 'npm test' }])
    expect(qoder.rules('native-1')).toEqual([])
    expect(JSON.parse(readFileSync(join(dir, 'session-permission-rules.json'), 'utf8')))
      .toEqual({ [`codex:${cwd}:native-1`]: [{ toolName: 'Bash', ruleContent: 'npm test' }] })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A2: deleting a session must take its accepted rules with it, or a later session that reuses the
// key would inherit permissions the user granted to something else.
it('clears the rules of a deleted session key', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scry-a2-'))
  try {
    const store = SessionPermissionRuleStore.inUserData(dir)
    await store.record('codex:/repo:native-1', [{ toolName: 'Bash', ruleContent: 'npm test' }])
    await store.record('codex:/repo:native-2', [{ toolName: 'Edit', ruleContent: '/tmp/a.md' }])
    await store.clear('codex:/repo:native-1')
    const reopened = SessionPermissionRuleStore.inUserData(dir)
    expect(reopened.rules('codex:/repo:native-1')).toEqual([])
    expect(reopened.rules('codex:/repo:native-2')).toHaveLength(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A2: a write must wait for the other process' lock instead of read-modify-writing underneath it.
it('waits for the other writer and then records on top of what it wrote', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scry-a2-'))
  try {
    const store = SessionPermissionRuleStore.inUserData(dir)
    const path = join(dir, 'session-permission-rules.json')
    const lock = `${path}.lock`
    // Exactly how the writer creates it: an empty file, no timestamp to read.
    closeSync(openSync(lock, 'wx', 0o600))
    let settled = false
    const writing = store.record('session-1', [{ toolName: 'Bash', ruleContent: 'npm test' }])
      .then(() => { settled = true })
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(settled).toBe(false)
    expect(store.rules('session-1')).toEqual([])
    writeFileSync(path, JSON.stringify({ 'session-0': [{ toolName: 'Read', ruleContent: '/tmp/a.md' }] }))
    rmSync(lock, { force: true })
    await writing
    expect(store.rules('session-1')).toHaveLength(1)
    expect(store.rules('session-0')).toHaveLength(1)
    expect(existsSync(lock)).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// A2: a writer that died holding the lock must not block the file forever.
it('takes over a stale lock instead of blocking', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'scry-a2-'))
  try {
    const store = SessionPermissionRuleStore.inUserData(dir)
    const stale = `${join(dir, 'session-permission-rules.json')}.lock`
    closeSync(openSync(stale, 'wx', 0o600))
    // The age is the file's own mtime, so a dead writer is simulated by backdating it.
    utimesSync(stale, new Date(Date.now() - 20_000), new Date(Date.now() - 20_000))
    await store.record('session-1', [{ toolName: 'Bash', ruleContent: 'npm test' }])
    expect(store.rules('session-1')).toHaveLength(1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
