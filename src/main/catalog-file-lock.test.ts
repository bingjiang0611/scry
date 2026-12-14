import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withFileLock } from './catalog-file-lock'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function target(): string {
  const dir = mkdtempSync(join(tmpdir(), 'scry-file-lock-'))
  dirs.push(dir)
  return join(dir, 'catalog.json')
}

function clock(start = 1_000_000) {
  let now = start
  return { now: () => now, sleep: (ms: number) => { now += ms } }
}

describe('catalog file lock', () => {
  it('holds the lock while running, re-enters in the same process, and releases afterwards', () => {
    const file = target()
    const seen: boolean[] = []
    const result = withFileLock(file, () => {
      seen.push(existsSync(`${file}.lock`))
      return withFileLock(file, () => {
        seen.push(existsSync(`${file}.lock`))
        return 7
      })
    })
    expect(result).toBe(7)
    expect(seen).toEqual([true, true])
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  it('releases the lock when the protected work throws', () => {
    const file = target()
    expect(() => withFileLock(file, () => { throw new Error('boom') })).toThrow('boom')
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  it('waits for a live owner and gives up with a named error instead of writing without the lock', () => {
    const file = target()
    writeFileSync(`${file}.lock`, JSON.stringify({ pid: 424242, token: 'other' }))
    const time = clock(Date.now())
    let ran = false
    expect(() => withFileLock(file, () => { ran = true }, { ...time, timeoutMs: 200, ownerAlive: () => true }))
      .toThrow(/catalog_lock_timeout/)
    expect(ran).toBe(false)
    expect(JSON.parse(readFileSync(`${file}.lock`, 'utf8')).token).toBe('other')
  })

  it('takes over a lock whose owner process is gone', () => {
    const file = target()
    writeFileSync(`${file}.lock`, JSON.stringify({ pid: 424242, token: 'dead' }))
    expect(withFileLock(file, () => 'ran', { ownerAlive: () => false })).toBe('ran')
    expect(existsSync(`${file}.lock`)).toBe(false)
  })

  it('takes over a lock that outlived any plausible write even when its owner still runs', () => {
    const file = target()
    writeFileSync(`${file}.lock`, JSON.stringify({ pid: 424242, token: 'stuck' }))
    const old = (Date.now() - 60_000) / 1000
    utimesSync(`${file}.lock`, old, old)
    expect(withFileLock(file, () => 'ran', { ownerAlive: () => true, staleMs: 30_000 })).toBe('ran')
  })

  it('takes over an unreadable lock only after a grace period', () => {
    const file = target()
    writeFileSync(`${file}.lock`, '')
    const time = clock(Date.now())
    expect(() => withFileLock(file, () => 'ran', { ...time, timeoutMs: 500 })).toThrow(/catalog_lock_timeout/)
    const old = (Date.now() - 5_000) / 1000
    utimesSync(`${file}.lock`, old, old)
    expect(withFileLock(file, () => 'ran')).toBe('ran')
  })

  it('never deletes a lock that another process took over in the meantime', () => {
    const file = target()
    withFileLock(file, () => {
      writeFileSync(`${file}.lock`, JSON.stringify({ pid: 424242, token: 'successor' }))
    })
    expect(JSON.parse(readFileSync(`${file}.lock`, 'utf8')).token).toBe('successor')
  })
})
