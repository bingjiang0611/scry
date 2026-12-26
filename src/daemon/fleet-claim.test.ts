import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type Database from 'better-sqlite3'
import {
  createFleetClaims,
  FleetClaimError,
  type FleetClaimDecision,
  type FleetClaims,
  type FleetClaimTransport,
  type FleetOccurrencePlan
} from './fleet-claim'

type LinkFault = 'drop' | 'hang' | 'corrupt' | 'error'

interface MeshNode {
  id: string
  dbFile: string
  raw: DatabaseSync
  db: Database.Database
  online: boolean
  claims: FleetClaims
  transport: FleetClaimTransport
  now: () => number
  callTimeoutMs: number
}

interface MeshOptions {
  now?: (id: string) => number
  callTimeoutMs?: number
}

const dirs: string[] = []
const meshes: FleetMesh[] = []

afterEach(() => {
  for (const mesh of meshes.splice(0)) mesh.close()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

class FleetMesh {
  private readonly list: MeshNode[] = []
  private readonly links = new Map<string, boolean>()
  private readonly faults = new Map<string, LinkFault>()
  readonly calls: { from: string; to: string; request: unknown }[] = []

  constructor(ids: string[], options: MeshOptions = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'scry-fleet-claim-'))
    dirs.push(dir)
    const callTimeoutMs = options.callTimeoutMs ?? 100
    meshes.push(this)
    for (const id of ids) {
      const dbFile = join(dir, `${id}.sqlite`)
      const raw = new DatabaseSync(dbFile)
      raw.exec('PRAGMA journal_mode = WAL')
      const node: MeshNode = {
        id,
        dbFile,
        raw,
        db: raw as unknown as Database.Database,
        online: true,
        claims: undefined as unknown as FleetClaims,
        transport: undefined as unknown as FleetClaimTransport,
        now: options.now ? () => options.now!(id) : Date.now,
        callTimeoutMs
      }
      this.list.push(node)
      node.transport = this.transportFor(node)
      node.claims = createFleetClaims({ db: node.db, transport: node.transport, now: node.now, callTimeoutMs })
    }
  }

  private linkOpen(from: string, to: string): boolean {
    return this.links.get(`${from}>${to}`) !== false
  }

  private transportFor(node: MeshNode): FleetClaimTransport {
    return {
      localId: node.id,
      peers: () => this.list.filter(peer => peer.id !== node.id).map(peer => ({
        id: peer.id,
        label: peer.id.toUpperCase(),
        online: peer.online && this.linkOpen(node.id, peer.id)
      })),
      call: async (peerId, request) => {
        this.calls.push({ from: node.id, to: peerId, request })
        const key = `${node.id}>${peerId}`
        const fault = this.faults.get(key)
        if (fault === 'drop' || fault === 'error') throw new Error(`injected_${fault}`)
        if (fault === 'hang') return new Promise<never>(() => {})
        const target = this.node(peerId)
        if (!target || !target.online || !this.linkOpen(node.id, peerId)) throw new Error('peer_unreachable')
        if (fault === 'corrupt') {
          return { op: 'claim.vote_result', status: 'voted', voterId: 'forged', occurrenceId: 'wrong', term: 1, executorId: peerId }
        }
        const reply = await target.claims.handle(node.id, request)
        return reply
      }
    }
  }

  private node(id: string): MeshNode | undefined {
    return this.list.find(node => node.id === id)
  }

  ids(): string[] {
    return this.list.map(node => node.id)
  }

  claims(id: string): FleetClaims {
    return this.node(id)!.claims
  }

  raw(id: string): DatabaseSync {
    return this.node(id)!.raw
  }

  registerAll(plan: FleetOccurrencePlan): void {
    for (const node of this.list) node.claims.registerPlan(plan)
  }

  async decide(id: string, plan: FleetOccurrencePlan): Promise<FleetClaimDecision> {
    return this.claims(id).decide(plan)
  }

  async decideAll(plan: FleetOccurrencePlan): Promise<{ id: string; decision: FleetClaimDecision }[]> {
    return Promise.all(this.list.map(async node => ({ id: node.id, decision: await node.claims.decide(plan) })))
  }

  setOnline(id: string, online: boolean): void {
    this.node(id)!.online = online
  }

  partition(groups: string[][]): void {
    const groupOf = new Map<string, number>()
    groups.forEach((group, index) => group.forEach(id => groupOf.set(id, index)))
    for (const from of this.list) {
      for (const to of this.list) {
        if (from.id === to.id) continue
        this.links.set(`${from.id}>${to.id}`, groupOf.get(from.id) === groupOf.get(to.id))
      }
    }
  }

  heal(): void {
    this.links.clear()
  }

  setFault(from: string, to: string, fault: LinkFault | undefined): void {
    const key = `${from}>${to}`
    if (fault) this.faults.set(key, fault)
    else this.faults.delete(key)
  }

  restart(id: string): void {
    const node = this.node(id)!
    node.raw.close()
    const raw = new DatabaseSync(node.dbFile)
    raw.exec('PRAGMA journal_mode = WAL')
    node.raw = raw
    node.db = raw as unknown as Database.Database
    node.transport = this.transportFor(node)
    node.claims = createFleetClaims({ db: node.db, transport: node.transport, now: node.now, callTimeoutMs: node.callTimeoutMs })
  }

  close(): void {
    for (const node of this.list) {
      try { node.raw.close() } catch { /* already closed by restart */ }
    }
  }
}

function byId(results: { id: string; decision: FleetClaimDecision }[], id: string): FleetClaimDecision {
  const found = results.find(entry => entry.id === id)
  if (!found) throw new Error(`missing result for ${id}`)
  return found.decision
}

const plan = (overrides: Partial<FleetOccurrencePlan> & { voterIds: readonly string[] }): FleetOccurrencePlan => ({
  occurrenceId: 'schedule-1:2026-12-24T09:00',
  mode: 'available',
  ...overrides
})

const voteRequest = (occurrenceId: string, term: unknown, executorId: unknown, extra: Record<string, unknown> = {}) => ({
  op: 'claim.vote',
  occurrenceId,
  term,
  executorId,
  ...extra
})

describe('fleet claims · available', () => {
  it('allows a single machine and separates voting/prepare from the start commit', async () => {
    const mesh = new FleetMesh(['a'])
    const p = plan({ occurrenceId: 'available-single', voterIds: ['a'] })
    mesh.registerAll(p)

    const decision = await mesh.decide('a', p)
    expect(decision).toMatchObject({
      status: 'execute', mode: 'available', executorId: 'a', local: true, assurance: 'single', partitionRisk: false, term: 1
    })
    if (decision.status !== 'execute') throw new Error('expected execute')
    expect(decision.quorum).toMatchObject({ mode: 'available', required: 1, received: 1, voterIds: ['a'] })
    expect(mesh.claims('a').status(p.occurrenceId)?.state.phase).toBe('prepared')

    // A repeated decide resumes the prepared grant without re-voting.
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'execute', assurance: 'prepared', term: 1 })
    const starts = await Promise.all([
      Promise.resolve(mesh.claims('a').beginStart(p.occurrenceId)),
      Promise.resolve(mesh.claims('a').beginStart(p.occurrenceId))
    ])
    expect(starts.filter(start => start.status === 'authorized')).toHaveLength(1)
    expect(starts.filter(start => start.status === 'already_started')).toHaveLength(1)
    expect(mesh.claims('a').recordStarted(p.occurrenceId, 'run-1')).toBe(true)
    expect(mesh.claims('a').status(p.occurrenceId)?.state).toMatchObject({ phase: 'started', runRef: 'run-1' })
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'already_started', phase: 'started', executorId: 'a' })
    expect(mesh.claims('a').beginStart(p.occurrenceId)).toMatchObject({ status: 'already_started', phase: 'started' })
    expect(mesh.claims('a').recordCompleted(p.occurrenceId)).toBe(true)
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'already_started', phase: 'completed' })
  })

  it('picks one deterministic primary when all machines decide concurrently', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'])
    const p = plan({ occurrenceId: 'available-concurrent', voterIds: ['c', 'a', 'b'] })
    mesh.registerAll(p)

    const results = await mesh.decideAll(p)
    expect(results.filter(r => r.decision.status === 'execute').map(r => r.id)).toEqual(['a'])
    expect(byId(results, 'a')).toMatchObject({
      status: 'execute', executorId: 'a', assurance: 'confirmed', partitionRisk: false, term: 1
    })
    if (byId(results, 'a').status === 'execute') {
      expect(byId(results, 'a')).toMatchObject({ quorum: { required: 3, received: 3, voterIds: ['a', 'b', 'c'] } })
    }
    expect(byId(results, 'b')).toMatchObject({ status: 'delegated', executorId: 'a', local: false, partitionRisk: false })
    expect(byId(results, 'c')).toMatchObject({ status: 'delegated', executorId: 'a', local: false })
    expect(mesh.claims('b').beginStart(p.occurrenceId)).toMatchObject({ status: 'not_authorized', reason: 'not_prepared' })
    expect(mesh.claims('c').beginStart(p.occurrenceId)).toMatchObject({ status: 'not_authorized', reason: 'not_prepared' })
    expect(mesh.claims('a').beginStart(p.occurrenceId)).toMatchObject({ status: 'authorized', executorId: 'a', term: 1 })
  })

  it('allows a single-machine or partitioned component to run but flags partition risk explicitly', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'])
    const p = plan({ occurrenceId: 'available-partition', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)
    mesh.partition([['a'], ['b', 'c']])

    const results = await mesh.decideAll(p)
    expect(byId(results, 'a')).toMatchObject({
      status: 'execute', executorId: 'a', assurance: 'single', partitionRisk: true
    })
    expect(byId(results, 'b')).toMatchObject({
      status: 'execute', executorId: 'b', assurance: 'confirmed', partitionRisk: true
    })
    expect(byId(results, 'c')).toMatchObject({ status: 'delegated', executorId: 'b' })
    // Partition duplicates are possible by design here; both sides must carry the explicit risk flag.
    expect(mesh.claims('a').beginStart(p.occurrenceId).status).toBe('authorized')
    expect(mesh.claims('b').beginStart(p.occurrenceId).status).toBe('authorized')
  })

  it('refuses to run while a connected peer fails, times out, or replies with malformed output, then recovers', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'], { callTimeoutMs: 25 })
    const p = plan({ occurrenceId: 'available-faults', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)

    mesh.setFault('a', 'b', 'error')
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'pending', reason: 'peer_unreachable' })
    expect(mesh.claims('a').beginStart(p.occurrenceId).status).toBe('not_authorized')

    mesh.setFault('a', 'b', 'hang')
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'pending', reason: 'peer_timeout' })

    mesh.setFault('a', 'b', 'corrupt')
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'pending', reason: 'malformed_reply' })
    expect(mesh.claims('a').beginStart(p.occurrenceId).status).toBe('not_authorized')

    mesh.setFault('a', 'b', undefined)
    expect(await mesh.decide('a', p)).toMatchObject({
      status: 'execute', assurance: 'confirmed', partitionRisk: false, executorId: 'a'
    })
    expect(mesh.claims('a').beginStart(p.occurrenceId).status).toBe('authorized')
  })

  it('rejects an executor or voter outside the authoritative local plan', async () => {
    const mesh = new FleetMesh(['a', 'b'])
    const p = plan({ occurrenceId: 'available-membership', voterIds: ['a', 'b'] })
    mesh.registerAll(p)
    expect(await mesh.decide('b', plan({ occurrenceId: 'available-b-not-member', voterIds: ['a'] })))
      .toMatchObject({ status: 'pending', reason: 'not_member' })
  })

  it('surfaces unknown instead of pending when peers hold unreleased votes in available mode', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'])
    const p = plan({ occurrenceId: 'available-peer-unreleased-unknown', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)
    mesh.setOnline('b', false)
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'execute', executorId: 'a', term: 1 })

    mesh.setOnline('a', false)
    mesh.setOnline('b', true)
    expect(await mesh.decide('b', p)).toMatchObject({
      status: 'unknown', reason: 'revote_not_released', phase: 'unknown'
    })
    expect(mesh.claims('b').beginStart(p.occurrenceId).status).toBe('not_authorized')
    expect(mesh.claims('b').status(p.occurrenceId)?.state.phase).toBe('idle')
  })

  it('uses the caller plan for membership, not transport peers or RPC fields', async () => {
    const mesh = new FleetMesh(['a', 'b', 'outsider'])
    const p = plan({ occurrenceId: 'available-authoritative-members', voterIds: ['a', 'b'] })
    mesh.registerAll(p)
    expect(await mesh.decide('outsider', p)).toMatchObject({ status: 'pending', reason: 'not_member' })
    expect(await mesh.decide('a', p)).toMatchObject({
      status: 'execute', executorId: 'a', assurance: 'confirmed', partitionRisk: false
    })
    expect(await mesh.claims('outsider').handle('a', voteRequest(p.occurrenceId, 1, 'a')))
      .toEqual({ op: 'claim.error', error: 'not_member' })
    expect(await mesh.claims('b').handle('outsider', voteRequest(p.occurrenceId, 1, 'a')))
      .toEqual({ op: 'claim.error', error: 'not_member' })
  })
})

describe('fleet claims · strict', () => {
  it('keeps quorum fixed to the member snapshot even when voters are offline', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c', 'd', 'e'], { callTimeoutMs: 15 })
    const p = plan({ occurrenceId: 'strict-quorum', mode: 'strict', voterIds: ['e', 'd', 'c', 'b', 'a'] })
    mesh.registerAll(p)
    mesh.setOnline('d', false)
    mesh.setOnline('e', false)

    const first = await mesh.decide('a', p)
    expect(first).toMatchObject({
      status: 'execute', mode: 'strict', executorId: 'a', assurance: 'quorum', partitionRisk: false
    })
    if (first.status !== 'execute') throw new Error('expected execute')
    expect(first.quorum).toMatchObject({ mode: 'strict', required: 3, received: 3 })
    expect(first.quorum.voterIds).toEqual(['a', 'b', 'c', 'd', 'e'])

    const p2 = plan({ occurrenceId: 'strict-quorum-short', mode: 'strict', voterIds: p.voterIds })
    mesh.registerAll(p2)
    mesh.setOnline('c', false)
    const results = await mesh.decideAll(p2)
    expect(byId(results, 'a')).toMatchObject({ status: 'pending', reason: 'no_quorum' })
    if (byId(results, 'a').status === 'pending') {
      expect(byId(results, 'a')).toMatchObject({ quorum: { required: 3, received: 2 } })
    }
    expect(byId(results, 'b')).toMatchObject({ status: 'delegated', executorId: 'a' })
    expect(mesh.claims('a').beginStart(p2.occurrenceId).status).toBe('not_authorized')

    mesh.setOnline('c', true)
    expect(await mesh.decide('a', p2)).toMatchObject({
      status: 'execute', assurance: 'quorum', executorId: 'a'
    })
  })

  it('produces at most one confirmed owner across a 3/2 partition without shrinking quorum', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c', 'd', 'e'], { callTimeoutMs: 15 })
    const p = plan({ occurrenceId: 'strict-partition', mode: 'strict', voterIds: ['a', 'b', 'c', 'd', 'e'] })
    mesh.registerAll(p)
    mesh.partition([['a', 'b', 'c'], ['d', 'e']])

    const results = await mesh.decideAll(p)
    expect(results.filter(entry => entry.decision.status === 'execute').map(entry => entry.id)).toEqual(['a'])
    expect(byId(results, 'a')).toMatchObject({ status: 'execute', executorId: 'a', assurance: 'quorum' })
    expect(byId(results, 'b')).toMatchObject({ status: 'delegated', executorId: 'a' })
    expect(byId(results, 'c')).toMatchObject({ status: 'delegated', executorId: 'a' })
    expect(byId(results, 'd')).toMatchObject({ status: 'pending', reason: 'no_quorum' })
    if (byId(results, 'd').status === 'pending') {
      expect(byId(results, 'd')).toMatchObject({ quorum: { required: 3, received: 2 } })
    }
    expect(byId(results, 'e')).toMatchObject({ status: 'delegated', executorId: 'd' })

    mesh.heal()
    expect(await mesh.decide('d', p)).toMatchObject({ status: 'delegated', executorId: 'a' })
    expect(mesh.claims('d').beginStart(p.occurrenceId).status).toBe('not_authorized')
    expect(mesh.claims('a').beginStart(p.occurrenceId)).toMatchObject({ status: 'authorized', executorId: 'a', term: 1 })
  })

  it('switches machines before start only after the prepared executor releases', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'])
    const p = plan({ occurrenceId: 'strict-release', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)

    expect(await mesh.decide('a', p)).toMatchObject({ status: 'execute', executorId: 'a', term: 1 })
    mesh.setOnline('a', false)
    expect(await mesh.decide('b', p)).toMatchObject({
      status: 'unknown', reason: 'revote_not_released', executorId: 'a', phase: 'unknown'
    })
    expect(mesh.claims('b').beginStart(p.occurrenceId).status).toBe('not_authorized')
    mesh.setOnline('a', true)

    const release = await mesh.claims('a').releasePrepared(p.occurrenceId)
    expect(release).toMatchObject({ occurrenceId: p.occurrenceId, executorId: 'a', term: 1 })
    expect(mesh.claims('a').beginStart(p.occurrenceId)).toMatchObject({ status: 'not_authorized', reason: 'released' })

    const next = await mesh.decide('b', p)
    expect(next).toMatchObject({ status: 'execute', executorId: 'b', term: 2 })
    expect(mesh.claims('b').beginStart(p.occurrenceId)).toMatchObject({ status: 'authorized', executorId: 'b', term: 2 })
    expect(await mesh.claims('b').handle('a', voteRequest(p.occurrenceId, 2, 'b'))).toMatchObject({
      op: 'claim.vote_result', status: 'rejected', reason: 'started'
    })
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'delegated', executorId: 'b' })
    expect(mesh.claims('c').status(p.occurrenceId)?.vote).toMatchObject({ term: 2, executorId: 'b' })

    const oldRelease = mesh.calls.find(call => call.from === 'a' && call.to === 'b' && (call.request as { op?: string }).op === 'claim.release')
    expect(oldRelease).toBeDefined()
    expect(await mesh.claims('c').handle('a', oldRelease!.request)).toMatchObject({
      op: 'claim.release_result', status: 'rejected', reason: 'release_not_applicable'
    })
    const oldVote = mesh.calls.find(call =>
      call.from === 'a' && call.to === 'c' &&
      (call.request as { op?: string; term?: number }).op === 'claim.vote' &&
      (call.request as { term?: number }).term === 1
    )
    expect(oldVote).toBeDefined()
    expect(await mesh.claims('c').handle('a', oldVote!.request)).toMatchObject({
      op: 'claim.vote_result', status: 'rejected', reason: 'stale_term'
    })
  })

  it('never reassigns after beginStart and never retries once the outcome may be started', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'])
    const p = plan({ occurrenceId: 'strict-no-retry', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'execute', executorId: 'a' })
    expect(mesh.claims('a').beginStart(p.occurrenceId)).toMatchObject({ status: 'authorized', executorId: 'a' })
    expect(mesh.claims('a').recordStarted(p.occurrenceId, 'run-a')).toBe(true)
    expect(await mesh.claims('a').releasePrepared(p.occurrenceId)).toBeNull()

    mesh.setOnline('a', false)
    expect(await mesh.decide('b', p)).toMatchObject({
      status: 'unknown', reason: 'revote_not_released', executorId: 'a'
    })
    expect(mesh.claims('b').beginStart(p.occurrenceId).status).toBe('not_authorized')
    mesh.setOnline('a', true)

    mesh.restart('a')
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'already_started', executorId: 'a', phase: 'started' })
    expect(mesh.claims('a').beginStart(p.occurrenceId)).toMatchObject({ status: 'already_started', phase: 'started' })
    expect(mesh.claims('a').recordCompleted(p.occurrenceId)).toBe(true)
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'already_started', phase: 'completed' })

    const p2 = plan({ occurrenceId: 'strict-starting-crash', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p2)
    expect(await mesh.decide('a', p2)).toMatchObject({ status: 'execute', executorId: 'a' })
    expect(mesh.claims('a').beginStart(p2.occurrenceId)).toMatchObject({ status: 'authorized' })
    mesh.restart('a')
    expect(await mesh.decide('a', p2)).toMatchObject({
      status: 'unknown', executorId: 'a', phase: 'starting', reason: 'start_possible'
    })
    expect(await mesh.claims('a').releasePrepared(p2.occurrenceId)).toBeNull()

    mesh.raw('a').prepare("UPDATE fleet_claim_state SET phase = 'unknown' WHERE occurrence_id = ?").run(p2.occurrenceId)
    expect(await mesh.decide('a', p2)).toMatchObject({ status: 'unknown', executorId: 'a', phase: 'unknown' })
    expect(await mesh.claims('a').releasePrepared(p2.occurrenceId)).toBeNull()
    expect(mesh.claims('a').beginStart(p2.occurrenceId)).toMatchObject({ status: 'already_started', phase: 'unknown' })
    expect(mesh.claims('a').recordStarted(p2.occurrenceId, 'run-late')).toBe(false)
  })

  it('surfaces unknown instead of pending forever when an unreleased prior executor is unreachable', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'])
    const p = plan({ occurrenceId: 'strict-unreleased-unknown', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'execute', executorId: 'a', term: 1 })
    expect(mesh.claims('a').beginStart(p.occurrenceId)).toMatchObject({ status: 'authorized', executorId: 'a' })
    expect(mesh.claims('a').recordStarted(p.occurrenceId, 'run-a')).toBe(true)
    mesh.setOnline('a', false)

    for (let attempt = 0; attempt < 3; attempt++) {
      expect(await mesh.decide('b', p)).toMatchObject({
        status: 'unknown', reason: 'revote_not_released', executorId: 'a', phase: 'unknown'
      })
    }
    expect(mesh.claims('b').beginStart(p.occurrenceId).status).toBe('not_authorized')
    expect(mesh.claims('c').beginStart(p.occurrenceId).status).toBe('not_authorized')
    expect(mesh.claims('b').status(p.occurrenceId)?.vote).toMatchObject({ term: 1, executorId: 'a' })
    expect(mesh.claims('b').status(p.occurrenceId)?.state.phase).toBe('idle')

    mesh.setOnline('a', true)
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'already_started', executorId: 'a', phase: 'started' })
  })

  it('surfaces unknown instead of pending when peers hold unreleased votes for another executor', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c', 'd', 'e'], { callTimeoutMs: 15 })
    const p = plan({ occurrenceId: 'strict-peer-unreleased-unknown', mode: 'strict', voterIds: ['a', 'b', 'c', 'd', 'e'] })
    mesh.registerAll(p)
    mesh.setOnline('b', false)
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'execute', executorId: 'a', term: 1 })
    expect(mesh.claims('a').status(p.occurrenceId)?.vote).toMatchObject({ term: 1, executorId: 'a' })

    mesh.setOnline('a', false)
    mesh.setOnline('b', true)
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await mesh.decide('b', p)).toMatchObject({
        status: 'unknown', reason: 'revote_not_released', phase: 'unknown'
      })
    }
    expect(mesh.claims('b').beginStart(p.occurrenceId).status).toBe('not_authorized')
    expect(mesh.claims('c').status(p.occurrenceId)?.vote).toMatchObject({ term: 1, executorId: 'a' })

    mesh.setOnline('a', true)
    const release = await mesh.claims('a').releasePrepared(p.occurrenceId)
    expect(release).toMatchObject({ occurrenceId: p.occurrenceId, executorId: 'a', term: 1 })
    mesh.setOnline('a', false)
    expect(await mesh.decide('b', p)).toMatchObject({ status: 'execute', executorId: 'b', term: 2 })
    expect(mesh.claims('b').beginStart(p.occurrenceId)).toMatchObject({ status: 'authorized', executorId: 'b', term: 2 })
  })

  it('persists a prepared grant across restart and fails closed on a corrupted ballot', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'])
    const p = plan({ occurrenceId: 'strict-restart-prepared', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)
    expect(() => mesh.claims('a').registerPlan({ ...p, mode: 'available' })).toThrow(FleetClaimError)
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'execute', executorId: 'a', term: 1 })

    mesh.restart('a')
    expect(await mesh.decide('a', p)).toMatchObject({
      status: 'execute', assurance: 'prepared', executorId: 'a', term: 1
    })
    expect(mesh.claims('a').beginStart(p.occurrenceId)).toMatchObject({ status: 'authorized', executorId: 'a', term: 1 })

    const pBad = plan({ occurrenceId: 'strict-corrupted-ballot', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(pBad)
    expect(await mesh.decide('a', pBad)).toMatchObject({ status: 'execute', executorId: 'a' })
    mesh.raw('a').prepare(
      'UPDATE fleet_claim_ballot SET voter_ids = ? WHERE occurrence_id = ? AND term = 1'
    ).run('not-json', pBad.occurrenceId)
    expect(await mesh.decide('a', pBad)).toMatchObject({
      status: 'unknown', reason: 'prepared_without_valid_ballot'
    })
    expect(() => mesh.claims('a').beginStart(pBad.occurrenceId)).toThrow(FleetClaimError)
  })
})

describe('fleet claims · protocol hardening', () => {
  it('records at most one vote per voter and rejects conflicts and unreleased revotes', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'])
    const p = plan({ occurrenceId: 'vote-once', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)
    const b = mesh.claims('b')

    expect(await b.handle('a', voteRequest(p.occurrenceId, 1, 'a'))).toMatchObject({
      op: 'claim.vote_result', status: 'voted', voterId: 'b', executorId: 'a', term: 1
    })
    expect(await b.handle('c', voteRequest(p.occurrenceId, 1, 'c'))).toMatchObject({
      op: 'claim.vote_result', status: 'rejected', reason: 'vote_conflict'
    })
    expect(await b.handle('a', voteRequest(p.occurrenceId, 1, 'a'))).toMatchObject({
      op: 'claim.vote_result', status: 'voted'
    })
    expect(await b.handle('c', voteRequest(p.occurrenceId, 2, 'c'))).toMatchObject({
      op: 'claim.vote_result', status: 'rejected', reason: 'revote_not_released'
    })
    expect(mesh.raw('b').prepare('SELECT COUNT(*) AS n FROM fleet_claim_vote WHERE occurrence_id = ?').get(p.occurrenceId))
      .toMatchObject({ n: 1 })
    expect(mesh.claims('b').status(p.occurrenceId)?.vote).toMatchObject({ term: 1, executorId: 'a' })
    expect(b.beginStart(p.occurrenceId).status).toBe('not_authorized')

    const p2 = plan({ occurrenceId: 'vote-race', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p2)
    const replies = await Promise.all([
      mesh.claims('c').handle('a', voteRequest(p2.occurrenceId, 1, 'a')),
      mesh.claims('c').handle('b', voteRequest(p2.occurrenceId, 1, 'b'))
    ])
    expect(replies.filter(reply => (reply as { status?: string }).status === 'voted')).toHaveLength(1)
    expect(replies.find(reply => (reply as { status?: string }).status === 'rejected')).toMatchObject({
      reason: 'vote_conflict'
    })
  })

  it('rejects ungrouped, forged, malformed and stale requests without authorizing anything', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'])
    const p = plan({ occurrenceId: 'strict-auth', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'execute', executorId: 'a' })
    const captured = mesh.calls.find(call => call.from === 'a' && call.to === 'b' && (call.request as { op?: string }).op === 'claim.vote')
    expect(captured).toBeDefined()
    const b = mesh.claims('b')

    expect(await b.handle('outsider', voteRequest(p.occurrenceId, 1, 'a'))).toEqual({ op: 'claim.error', error: 'not_member' })
    expect(await b.handle('a', voteRequest('unknown-occurrence', 1, 'a'))).toEqual({ op: 'claim.error', error: 'unknown_occurrence' })
    expect(await b.handle('a', voteRequest(p.occurrenceId, 0, 'a'))).toEqual({ op: 'claim.error', error: 'invalid_request' })
    expect(await b.handle('a', voteRequest(p.occurrenceId, -1, 'a'))).toEqual({ op: 'claim.error', error: 'invalid_request' })
    expect(await b.handle('a', voteRequest(p.occurrenceId, 1.5, 'a'))).toEqual({ op: 'claim.error', error: 'invalid_request' })
    expect(await b.handle('a', voteRequest(p.occurrenceId, Number.MAX_SAFE_INTEGER + 1, 'a')))
      .toEqual({ op: 'claim.error', error: 'invalid_request' })
    expect(await b.handle('a', voteRequest(p.occurrenceId, 1, 'a', { mode: 'available' })))
      .toEqual({ op: 'claim.error', error: 'mode_mismatch' })
    expect(await b.handle('a', voteRequest(p.occurrenceId, 1, 'outsider', { voterIds: ['outsider'] })))
      .toMatchObject({ op: 'claim.vote_result', status: 'rejected', reason: 'executor_not_member' })
    expect(await b.handle('a', { op: 'claim.other', occurrenceId: p.occurrenceId })).toEqual({ op: 'claim.error', error: 'unknown_op' })
    expect(await b.handle('a', { op: 'other', occurrenceId: p.occurrenceId })).toEqual({ op: 'claim.error', error: 'unknown_op' })
    expect(await b.handle('a', null)).toEqual({ op: 'claim.error', error: 'invalid_request' })
    expect(await b.handle('a', { op: 'claim.status' })).toEqual({ op: 'claim.error', error: 'invalid_request' })
    expect(await b.handle('a', { op: 'claim.status', occurrenceId: p.occurrenceId })).toMatchObject({
      op: 'claim.status_result', voterId: 'b', vote: { term: 1, executorId: 'a' }, state: { phase: 'idle' }
    })

    expect(await b.handle('c', { op: 'claim.release', occurrenceId: p.occurrenceId, term: 1, executorId: 'a' }))
      .toEqual({ op: 'claim.error', error: 'forged_sender' })
    expect(await b.handle('outsider', { op: 'claim.release', occurrenceId: p.occurrenceId, term: 1, executorId: 'outsider' }))
      .toEqual({ op: 'claim.error', error: 'not_member' })
    expect(await b.handle('c', { op: 'claim.release', occurrenceId: p.occurrenceId, term: 1, executorId: 'c' }))
      .toMatchObject({ op: 'claim.release_result', status: 'rejected', reason: 'release_not_applicable' })
    expect(await b.handle('a', { op: 'claim.release', occurrenceId: p.occurrenceId, term: 2, executorId: 'a' }))
      .toMatchObject({ op: 'claim.release_result', status: 'rejected', reason: 'release_not_applicable' })

    // Replaying the old vote is idempotent for the voter but authorizes no local execution.
    expect(await b.handle('a', captured!.request)).toMatchObject({ op: 'claim.vote_result', status: 'voted' })
    expect(mesh.claims('b').status(p.occurrenceId)?.state.phase).toBe('idle')
    expect(b.beginStart(p.occurrenceId).status).toBe('not_authorized')
    expect(mesh.claims('a').beginStart(p.occurrenceId)).toMatchObject({ status: 'authorized', executorId: 'a' })
  })

  it('does not let clock skew expire or reassign ownership', async () => {
    let aClock = 1
    const mesh = new FleetMesh(['a', 'b', 'c'], {
      now: id => (id === 'a' ? aClock : id === 'b' ? 9_000_000_000_000 : 7)
    })
    const p = plan({ occurrenceId: 'clock-skew', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'execute', executorId: 'a', term: 1 })

    aClock = 10_000_000_000_000
    expect(await mesh.decide('a', p)).toMatchObject({
      status: 'execute', assurance: 'prepared', executorId: 'a', term: 1
    })
    expect(await mesh.decide('b', p)).toMatchObject({ status: 'delegated', executorId: 'a' })
    expect(mesh.claims('b').beginStart(p.occurrenceId).status).toBe('not_authorized')
    expect(mesh.claims('a').beginStart(p.occurrenceId)).toMatchObject({ status: 'authorized', executorId: 'a' })
  })

  it('fails closed on invalid plans and corrupted persisted state', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'])
    const p = plan({ occurrenceId: 'corrupted', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)
    expect(() => mesh.claims('a').registerPlan({ occurrenceId: 'bad', voterIds: [] })).toThrow(FleetClaimError)
    expect(() => mesh.claims('a').registerPlan({ occurrenceId: 'bad', voterIds: ['a', 'a'] })).toThrow(FleetClaimError)
    expect(() => mesh.claims('a').registerPlan({ occurrenceId: '   ', voterIds: ['a'] })).toThrow(FleetClaimError)

    mesh.raw('a').prepare('UPDATE fleet_claim_plan SET voter_ids = ? WHERE occurrence_id = ?').run('not-json', p.occurrenceId)
    await expect(mesh.decide('a', p)).rejects.toMatchObject({ code: 'corrupted_plan' })
    expect(await mesh.claims('a').handle('b', { op: 'claim.status', occurrenceId: p.occurrenceId }))
      .toEqual({ op: 'claim.error', error: 'corrupted_plan' })

    mesh.raw('b').prepare("UPDATE fleet_claim_state SET phase = 'bogus' WHERE occurrence_id = ?").run(p.occurrenceId)
    await expect(mesh.decide('b', p)).rejects.toMatchObject({ code: 'corrupted_state' })
    expect(await mesh.claims('b').handle('a', { op: 'claim.status', occurrenceId: p.occurrenceId }))
      .toEqual({ op: 'claim.error', error: 'corrupted_state' })

    mesh.raw('c').prepare("UPDATE fleet_claim_plan SET fingerprint = 'tampered' WHERE occurrence_id = ?").run(p.occurrenceId)
    await expect(mesh.decide('c', p)).rejects.toMatchObject({ code: 'corrupted_plan' })

    const pMissing = plan({ occurrenceId: 'corrupted-missing-state', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(pMissing)
    mesh.raw('a').prepare('DELETE FROM fleet_claim_state WHERE occurrence_id = ?').run(pMissing.occurrenceId)
    await expect(mesh.decide('a', pMissing)).rejects.toMatchObject({ code: 'corrupted_state' })

    const pVote = plan({ occurrenceId: 'corrupted-vote', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(pVote)
    expect(await mesh.decide('a', pVote)).toMatchObject({ status: 'execute', executorId: 'a' })
    mesh.raw('b').prepare("UPDATE fleet_claim_vote SET term = 'bad' WHERE occurrence_id = ? AND voter_id = 'b'")
      .run(pVote.occurrenceId)
    expect(() => mesh.claims('b').status(pVote.occurrenceId)).toThrow(FleetClaimError)
    expect(await mesh.claims('b').handle('a', { op: 'claim.status', occurrenceId: pVote.occurrenceId }))
      .toEqual({ op: 'claim.error', error: 'corrupted_state' })
  })

  it('serializes release against beginStart so exactly one of cancel or start wins', async () => {
    const mesh = new FleetMesh(['a', 'b', 'c'])
    const p = plan({ occurrenceId: 'race-release-start', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p)
    expect(await mesh.decide('a', p)).toMatchObject({ status: 'execute', executorId: 'a' })

    const pendingRelease = mesh.claims('a').releasePrepared(p.occurrenceId)
    expect(mesh.claims('a').beginStart(p.occurrenceId)).toMatchObject({ status: 'not_authorized', reason: 'released' })
    expect(await pendingRelease).toMatchObject({ executorId: 'a', term: 1 })

    const p2 = plan({ occurrenceId: 'race-start-release', mode: 'strict', voterIds: ['a', 'b', 'c'] })
    mesh.registerAll(p2)
    expect(await mesh.decide('a', p2)).toMatchObject({ status: 'execute', executorId: 'a' })
    expect(mesh.claims('a').beginStart(p2.occurrenceId)).toMatchObject({ status: 'authorized', executorId: 'a' })
    expect(await mesh.claims('a').releasePrepared(p2.occurrenceId)).toBeNull()
  })
})
