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

it('cuts a turn larger than the per-turn budget, and says the turn is truncated', async () => {
  const { authority } = await grantedAuthority()
  const heavy = (count: number) => Array.from({ length: count }, (_unused, index) => ({ kind: 'output' as const, text: `i${index}` }))
  const gw = new RemoteGateway({ authority, ledger: new SessionLedger({ store: new MemoryLedgerStore() }), historyTurnsPage: { read: async ({ before }) => ({
    turns: [{ userText: 'a', items: heavy(before === undefined ? 600 : 1200) }],
    offset: 0, totalTurns: 1, hasOlder: false, snapshot: 'items', source: 'indexed_archive' as const,
    completeness: 'complete' as const
  }) } })
  const first = await gw.readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x' })
  expect(first.turns[0].items).toHaveLength(HISTORY_PAGE_BUDGET.first.turnItems)
  // 少了一半的证据就必须说出来：这一轮变成 partial，并带上被截断的标记。
  expect(first.turns[0].itemsTruncated).toBe(true)
  expect(first.completeness).toBe('partial')
  const older = await gw.readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x', before: 1, snapshot: first.snapshot })
  expect(older.turns[0].items).toHaveLength(HISTORY_PAGE_BUDGET.older.turnItems)
  expect(older.turns[0].itemsTruncated).toBe(true)
})

it('keeps a turn under the per-turn budget whole and keeps the page complete', async () => {
  const { authority } = await grantedAuthority()
  const gw = new RemoteGateway({ authority, ledger: new SessionLedger({ store: new MemoryLedgerStore() }), historyTurnsPage: { read: async () => ({
    turns: [{ userText: 'a', items: Array.from({ length: 3 }, (_u, index) => ({ kind: 'output' as const, text: `i${index}` })) }],
    offset: 0, totalTurns: 1, hasOlder: false, snapshot: 'items', source: 'indexed_archive' as const,
    completeness: 'complete' as const
  }) } })
  const page = await gw.readHistoryTurnsPage(CERT, { providerId: 'pi', cwd: '/w', externalSessionId: 'x' })
  expect(page.turns[0].itemsTruncated).toBeUndefined()
  expect(page.completeness).toBe('complete')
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
})
