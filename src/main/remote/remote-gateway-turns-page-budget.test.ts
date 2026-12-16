import { describe, it, expect, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { PairingAuthority, type IssuedPairingCertificate, type PairingDependencies, type PairingPersistence, type PairingState } from './pairing'
import { SessionLedger, type LedgerEvent, type LedgerStore } from './session-ledger'
import { RemoteGateway } from './remote-gateway'
import { HISTORY_PAGE_BUDGET } from '../../shared/session-history'

/**
 * D6/G7: one turns page carries the baseline budget, so the device asks for the newest page and then
 * walks older pages with the cursor the host returned. Kept apart from the gateway suite so the page
 * budget has one focused home.
 */

const KEY = 'a'.repeat(64)
const CSR = 'b'.repeat(64)
const ANCHOR = 'c'.repeat(64)
const CERT = 'd'.repeat(64)

class MemoryPairingStore implements PairingPersistence {
  value: PairingState | undefined
  assertAvailable(): void {}
  load(): unknown { return structuredClone(this.value) }
  commit(state: PairingState): void { this.value = structuredClone(state) }
}

class MemoryLedgerStore implements LedgerStore {
  log: LedgerEvent[] = []
  assertAvailable(): void {}
  loadAll(): LedgerEvent[] { return this.log.map((e) => ({ ...e })) }
  append(event: LedgerEvent): void { this.log.push({ ...event }) }
}

async function grantedAuthority() {
  const time = { wall: 1_000_000, monotonic: 0 }
  const issue = vi.fn(async ({ deviceId }: { deviceId: string }): Promise<IssuedPairingCertificate> => ({
    deviceId, certificatePEM: 'synthetic certificate, not cryptographic evidence', certificateSHA256: CERT,
    publicKeySHA256: KEY, expiresAt: time.wall + 3_600_000
  }))
  const deps: PairingDependencies = {
    store: new MemoryPairingStore(), hostId: randomUUID(), anchorSHA256: ANCHOR,
    clock: () => time.wall, monotonic: () => time.monotonic,
    verifyCSR: vi.fn(async (csrPEM: string) => ({ csrPEM, csrSHA256: CSR, publicKeySHA256: KEY })), issue
  }
  const authority = new PairingAuthority(deps)
  const pair = await authority.begin()
  await authority.prove({ pairingId: pair.pairingId, secret: pair.secret, csrPEM: 'CSR', deviceLabel: 'iPhone' }, KEY)
  const grant = await authority.confirmLocal(pair.pairingId, KEY)
  return { authority, deviceId: grant.deviceId }
}

describe('D6/G7: turns page budget', () => {
// D6/G7: the turns page follows the baseline budget — the newest page is 10 turns, an older page 40,
// and a page that holds user turns is bounded by the per-turn item budget (500 / 1000). `itemsWithoutTurn`
// (75 / 150) is the smaller bound for a page without any user turn, exactly as the baseline applies it.
it('serves the baseline turn budget even when every turn carries items', async () => {
  const { authority } = await grantedAuthority()
  const all = Array.from({ length: 120 }, (_unused, index) => ({
    userText: `turn-${index}`,
    items: Array.from({ length: 10 }, (_unusedItem, itemIndex) => ({ kind: 'output' as const, text: `t${index}-i${itemIndex}` }))
  }))
  const read = vi.fn(async ({ before }: { before?: number }) => {
    const end = before ?? all.length
    const limit = before === undefined ? HISTORY_PAGE_BUDGET.first.turns : HISTORY_PAGE_BUDGET.older.turns
    const start = Math.max(0, end - limit)
    return {
      turns: all.slice(start, end), offset: start, totalTurns: all.length, hasOlder: start > 0,
      snapshot: 'budget', source: 'indexed_archive' as const,
      completeness: start === 0 && end === all.length ? 'complete' as const : 'partial' as const
    }
  })
  const gw = new RemoteGateway({ authority, ledger: new SessionLedger({ store: new MemoryLedgerStore() }), historyTurnsPage: { read } })
  const first = await gw.readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x' })
  // 10 轮 × 10 条 = 100 条，超过 75；页轮数按用户轮算，所以一条也不该被挤掉。
  expect(first.turns).toHaveLength(HISTORY_PAGE_BUDGET.first.turns)
  expect(first.turns.at(-1)?.userText).toBe('turn-119')
  expect(first.offset).toBe(110)
  expect(first.turns.reduce((total, turn) => total + turn.items.length, 0))
    .toBeLessThanOrEqual(HISTORY_PAGE_BUDGET.first.turnItems)
  const older = await gw.readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x', before: first.offset, snapshot: first.snapshot })
  expect(older.turns.length).toBeLessThanOrEqual(HISTORY_PAGE_BUDGET.older.turns)
  expect(older.turns.at(-1)?.userText).toBe('turn-109')
  expect(older.offset).toBe(first.offset - older.turns.length)
  expect(older.hasOlder).toBe(true)
})

it('serves a turn larger than the per-turn budget whole instead of dropping its items', async () => {
  const { authority } = await grantedAuthority()
  const heavy = (count: number) => Array.from({ length: count }, (_unused, index) => ({ kind: 'output' as const, text: `i${index}` }))
  const gw = new RemoteGateway({ authority, ledger: new SessionLedger({ store: new MemoryLedgerStore() }), historyTurnsPage: { read: async ({ before }) => ({
    turns: [{ userText: 'a', items: heavy(before === undefined ? 600 : 1200) }],
    offset: 0, totalTurns: 1, hasOlder: false, snapshot: 'items', source: 'indexed_archive' as const,
    completeness: 'complete' as const
  }) } })
  const first = await gw.readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x' })
  // 一轮装不下就整轮送出：宁可超出页预算，也不悄悄丢掉用户看得见的条目。
  expect(first.turns[0].items).toHaveLength(600)
  const older = await gw.readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x', before: 1, snapshot: first.snapshot })
  expect(older.turns[0].items).toHaveLength(1200)
})

it('keeps a turn under the per-turn budget whole and keeps the page complete', async () => {
  const { authority } = await grantedAuthority()
  const gw = new RemoteGateway({ authority, ledger: new SessionLedger({ store: new MemoryLedgerStore() }), historyTurnsPage: { read: async () => ({
    turns: [{ userText: 'a', items: Array.from({ length: 3 }, (_u, index) => ({ kind: 'output' as const, text: `i${index}` })) }],
    offset: 0, totalTurns: 1, hasOlder: false, snapshot: 'items', source: 'indexed_archive' as const,
    completeness: 'complete' as const
  }) } })
  const page = await gw.readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x' })
  expect(page.turns[0].items).toHaveLength(3)
  expect(page.completeness).toBe('complete')
})

// G6: a discarded turn travels as an optional mark, so a client that knows the field skips it and an
// older client simply keeps its own paging. A garbage mark is refused: it is neither a turn to show nor
// one to hide.
it('carries the discard mark and refuses a malformed one', async () => {
  const { authority } = await grantedAuthority()
  const page = (discardedAt?: unknown) => ({
    turns: [{ userText: 'kept', items: [] }, { userText: 'gone', items: [], ...(discardedAt === undefined ? {} : { discardedAt }) }],
    offset: 0, totalTurns: 2, hasOlder: false, snapshot: 'marks', source: 'indexed_archive' as const,
    completeness: 'complete' as const
  })
  const gwFor = (value: unknown) => new RemoteGateway({
    authority, ledger: new SessionLedger({ store: new MemoryLedgerStore() }),
    historyTurnsPage: { read: async () => page(value) as never }
  })
  const marked = await gwFor(50).readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x' })
  expect(marked.turns[1].discardedAt).toBe(50)
  expect(marked.turns[1].userText).toBe('gone')
  await expect(gwFor(-1).readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x' }))
    .rejects.toThrow('invalid_history_turns_reply')
  await expect(gwFor('yesterday').readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x' }))
    .rejects.toThrow('invalid_history_turns_reply')
})

it('rejects a turn limit above the older-page budget instead of accepting any number', async () => {
  const { authority } = await grantedAuthority()
  const read = vi.fn(async () => ({ turns: [], offset: 0, totalTurns: 0, hasOlder: false, snapshot: 's', source: 'indexed_archive' as const, completeness: 'complete' as const }))
  const gw = new RemoteGateway({ authority, ledger: new SessionLedger({ store: new MemoryLedgerStore() }), historyTurnsPage: { read } })
  await expect(gw.readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x', limit: HISTORY_PAGE_BUDGET.older.turns + 1 }))
    .rejects.toThrow('invalid_history_turns_limit')
  await expect(gw.readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x', limit: HISTORY_PAGE_BUDGET.older.turns }))
    .resolves.toBeDefined()
})

it('gates the read-only background projection and refuses malformed summaries', async () => {
  const { authority } = await grantedAuthority()
  const summary = { source: 'pi' as const, state: 'working' as const, count: 2, tasks: [{ name: 'worker', kind: 'subagent' as const }], truncated: false }
  const page = (background?: unknown) => ({
    turns: [{ userText: 'a', items: [] }],
    offset: 0, totalTurns: 1, hasOlder: false, snapshot: 'background', source: 'indexed_archive' as const,
    completeness: 'complete' as const,
    ...(background === undefined ? {} : { background })
  })
  const gwFor = (background?: unknown) => new RemoteGateway({
    authority, ledger: new SessionLedger({ store: new MemoryLedgerStore() }),
    historyTurnsPage: { read: async () => page(background) as never }
  })
  const hidden = await gwFor(summary).readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x' })
  expect(hidden.background).toBeUndefined()
  const shown = await gwFor(summary).readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x', includeBackground: true })
  expect(shown.background).toEqual(summary)
  await expect(gwFor({ ...summary, count: 33 }).readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x', includeBackground: true }))
    .rejects.toThrow('invalid_history_turns_reply')
  await expect(gwFor({ ...summary, tasks: [{ name: 'x'.repeat(81), kind: 'subagent' }] }).readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x', includeBackground: true }))
    .rejects.toThrow('invalid_history_turns_reply')
  await expect(gwFor(summary).readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x', includeBackground: 'yes' as never }))
    .rejects.toThrow('invalid_history_turns_query')
})
})
