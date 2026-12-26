import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProviderId } from '../shared/provider'
import type { UsageAgentId } from '../shared/usage-identity'
import { readPiCreditRequests } from './pi-credit-reader'
import { isLegacyRotomReadProfile } from './legacy-rotom-binding'
import { createPiProfileRuntime } from './bootstrap/pi-profiles'
import { PI_CREDIT_COPY } from '../shared/constants/pi-credit-copy'
import type { QoderCreditEvidence, UsageAnalytics, UsageAnalyticsAggregate } from '../shared/trace'
import type { UsageAnalyticsBreakdownRow, UsageAnalyticsDailyAgentRow, UsageAnalyticsDailyProviderRow } from '../shared/trace-usage'
import { QODER_USD_PER_CREDIT } from '../shared/qoder-pricing'
import { dedupeCreditRequests, isCreditUsageEvidence, type CreditRequest } from '../shared/credit-usage'
import { qoderCreditRequests, type CreditTurn } from '../shared/qoder-credit-requests'
import { readTraceArchiveAsync } from './transcript-archive'

export { qoderCreditRequests } from '../shared/qoder-credit-requests'

export interface QoderCreditScope {
  recordedEvidence?: QoderCreditEvidence
  providerId?: 'qoder' | 'pi' | 'rotom'
  hasUsdCost?: number
  runId: string
  sessionId: string
  cwd: string
  tsStart: number
}

export interface QoderCreditRow extends QoderCreditScope {
  evidence: QoderCreditEvidence
}

const emptyEvidence = (): QoderCreditEvidence => ({
  credits: null, knownRequests: 0, missingRequests: 0, matchedTurns: 0, totalTurns: 1,
  source: 'qoder_native_transcript', completeness: 'partial'
})

const isPiRpcProvider = (providerId: ProviderId | undefined): boolean => providerId === 'pi' || providerId === 'rotom'
const productLabel = (providerId: ProviderId | undefined): string => providerId === 'rotom' ? 'Rotom' : 'Pi'
const copyFor = (providerId: ProviderId | undefined) => providerId === 'rotom'
  ? {
      entryBudgetReached: PI_CREDIT_COPY.entryBudgetReached.replace('Pi', 'Rotom'),
      unreadable: PI_CREDIT_COPY.unreadable.replace('Pi', 'Rotom')
    }
  : PI_CREDIT_COPY

const scopeKey = (scope: QoderCreditScope): string =>
  `${scope.providerId ?? 'qoder'}\0${scope.runId}\0${scope.sessionId}\0${scope.cwd}\0${scope.tsStart}\0${JSON.stringify(scope.recordedEvidence)}`

/** Reconcile an asynchronously read Credit snapshot with the latest SQLite scope.
 * Stable rows keep their lower-bound evidence, deleted/changed rows are dropped,
 * and newly arrived rows remain explicitly unavailable until the next refresh. */
export function reconcileQoderCreditRows(scopes: QoderCreditScope[], rows: QoderCreditRow[]): QoderCreditRow[] {
  const previous = new Map(rows.map((row) => [scopeKey(row), row.evidence]))
  return scopes.map((scope) => ({ ...scope, evidence: scope.recordedEvidence?.credits != null
    ? scope.recordedEvidence : previous.get(scopeKey(scope)) ?? scope.recordedEvidence ?? {
      ...emptyEvidence(), source: isPiRpcProvider(scope.providerId) ? 'pi_qoder_credit_observation' : 'qoder_native_transcript'
    } }))
}

/** Prefer the same TurnUsage evidence persisted by managed recorder. Native reads
 * are only a legacy fallback, never added on top of a recorded turn's credits.
 * Neither path mutates transcripts, archives, records or SQLite. */
export async function readQoderCreditRows(args: {
  scopes: QoderCreditScope[]
  userDataDir: string
  projectsDir: string
  piSessionRoot?: string
}): Promise<QoderCreditRow[]> {
  const recorded = args.scopes.filter((scope) => scope.recordedEvidence?.credits != null).map((scope) => ({ ...scope, evidence: scope.recordedEvidence! }))
  const pending = args.scopes.filter((scope) => scope.recordedEvidence?.credits == null)
  const native = await readNativeQoderCreditRows({ ...args, scopes: pending.filter((scope) => !isPiRpcProvider(scope.providerId)) })
  const sessions = new Map<string, QoderCreditScope[]>()
  for (const scope of pending.filter((scope) => isPiRpcProvider(scope.providerId))) {
    const key = `${scope.providerId ?? 'pi'}\0${scope.cwd}\0${scope.sessionId}`
    sessions.set(key, [...sessions.get(key) ?? [], scope])
  }
  const pi: QoderCreditRow[] = []
  let scanned = 0
  let legacyRotomProfiles: ReturnType<typeof createPiProfileRuntime> | undefined
  const resolveLegacyRotomProfile = async (id: string) => {
    legacyRotomProfiles ??= createPiProfileRuntime({ userDataDir: args.userDataDir })
    const profile = await legacyRotomProfiles.resolveLegacyRotomProfile(id)
    return profile ? { id: profile.id } : undefined
  }
  const budget = { remainingEntries: 1_000_000 }
  for (const scopes of sessions.values()) {
    const rows: QoderCreditRow[] = scopes.map((scope) => ({ ...scope,
      evidence: { ...(scope.recordedEvidence ?? emptyEvidence()), source: 'pi_qoder_credit_observation' } }))
    pi.push(...rows)
    if (++scanned > 200) {
      for (const row of rows) row.evidence.omissionReason = `${productLabel(row.providerId)} 计量扫描达到 200 个会话上限；未扫描轮次保留为不可用。`
      continue
    }
    const identity = scopes[0]
    const providerId: 'pi' | 'rotom' = identity.providerId === 'rotom' ? 'rotom' : 'pi'
    let archive: Awaited<ReturnType<typeof readTraceArchiveAsync>>
    try {
      archive = await readTraceArchiveAsync({ ...identity, userDataDir: args.userDataDir, providerId })
    } catch (error) {
      const copy = copyFor(providerId)
      for (const row of rows) row.evidence.omissionReason = copy.unreadable
      continue
    }
    if (!archive) continue
    const grouped = new Map<boolean, Array<{ scope: QoderCreditScope; row: QoderCreditRow }>>()
    for (const [index, scope] of scopes.entries()) {
      const profile = archive.turns.find((turn) => turn.runId === scope.runId)?.agentProfileId
      const legacyRotom = providerId === 'pi' && await isLegacyRotomReadProfile(profile ?? undefined, resolveLegacyRotomProfile)
      const group = grouped.get(legacyRotom) ?? []
      group.push({ scope, row: rows[index]! })
      grouped.set(legacyRotom, group)
    }
    for (const [legacyRotom, group] of grouped) {
      const turns = group.map(({ scope }) => ({ runId: scope.runId,
        providerTurnId: archive.turns.find((turn) => turn.runId === scope.runId)?.providerTurnId }))
      try {
        const parsed = await readPiCreditRequests({
          ...group[0]!.scope, providerId, ...(legacyRotom ? { legacyRotom: true } : {}),
          turns, sessionRoot: args.piSessionRoot, budget
        })
        for (const { row } of group) {
          const requests = parsed.requests.filter((request) => request.runId === row.runId)
          if (requests.length) row.evidence = { ...emptyEvidence(), source: 'pi_qoder_credit_observation' }
          if (parsed.incomplete) row.evidence.omissionReason = `${productLabel(row.providerId)} 日志末尾尚未写完；仅计入完整记录前缀。`
          if (parsed.matched.has(row.runId)) row.evidence.matchedTurns = 1
          for (const request of requests) {
            if (request.credits == null) row.evidence.missingRequests++
            else {
              row.evidence.credits = (row.evidence.credits ?? 0) + request.credits
              row.evidence.knownRequests++
            }
          }
          if (row.evidence.credits != null && !Number.isFinite(row.evidence.credits)) row.evidence.credits = null
        }
      } catch (error) {
        for (const { row } of group) {
          const copy = copyFor(row.providerId)
          row.evidence.omissionReason = error instanceof Error && error.message === 'Pi credit entry budget reached'
            ? copy.entryBudgetReached : copy.unreadable
        }
      }
    }
  }
  return [...recorded, ...native, ...pi]
}

async function readNativeQoderCreditRows(args: {
  scopes: QoderCreditScope[]
  userDataDir: string
  projectsDir: string
}): Promise<QoderCreditRow[]> {
  const rows = new Map(args.scopes.map((scope) => [scope.runId, { ...scope, evidence: { ...(scope.recordedEvidence ?? emptyEvidence()) } }]))
  const sessions = new Map<string, QoderCreditScope[]>()
  for (const scope of rows.values()) {
    const key = `${scope.cwd}\0${scope.sessionId}`
    sessions.set(key, [...sessions.get(key) ?? [], scope])
  }
  const fallback: Array<{ sessionId: string; turns: CreditTurn[] }> = []
  let scanned = 0
  for (const scopes of sessions.values()) {
    if (++scanned > 200) break
    const scope = scopes[0]
    try {
      const archive = await readTraceArchiveAsync({ ...scope, userDataDir: args.userDataDir, providerId: 'qoder' })
      if (!archive) continue
      const turns: CreditTurn[] = []
      for (const item of scopes) {
        const turn = archive.turns.find((candidate) => candidate.runId === item.runId)
        const credits = turn?.turnEvidence?.usage.value?.credits
        // The live Qoder SDK stream can omit metering on intermediate assistant
        // blocks while the completed native transcript contains it. An
        // unavailable recorder snapshot is therefore not authoritative: keep
        // it eligible for the native transcript fallback. Known snapshots
        // (including a real zero-credit request) remain authoritative so the
        // same request is never added twice.
        if (isCreditUsageEvidence(credits)) {
          rows.get(item.runId)!.evidence = {
            credits: credits.value!.amount ?? null,
            knownRequests: credits.value!.knownRequests, missingRequests: credits.value!.missingRequests,
            matchedTurns: 1, totalTurns: 1, source: 'qoder_recorded_usage', completeness: 'partial'
          }
          if (credits.status === 'unavailable') {
            turns.push({ ...item, providerTurnId: turn?.providerTurnId, forkTurnId: turn?.forkTurnId })
          }
        } else turns.push({ ...item, providerTurnId: turn?.providerTurnId, forkTurnId: turn?.forkTurnId })
      }
      if (turns.length) fallback.push({ sessionId: scope.sessionId, turns })
    } catch { /* Missing archived identity cannot authorize native attribution. */ }
  }
  if (!fallback.length) return [...rows.values()]
  const filesBySession = new Map<string, string[]>()
  const wanted = new Set(fallback.map((scope) => `${scope.sessionId}.jsonl`))
  try {
    const entries = await readdir(args.projectsDir, { withFileTypes: true })
    if (entries.length > 2_000) return [...rows.values()]
    let indexed = 0
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const directory = join(args.projectsDir, entry.name)
      let files
      try { files = await readdir(directory, { withFileTypes: true }) } catch { continue }
      indexed += files.length
      if (indexed > 100_000) return [...rows.values()]
      for (const file of files) {
        if (!file.isFile() || !wanted.has(file.name)) continue
        const sessionId = file.name.slice(0, -6)
        filesBySession.set(sessionId, [...filesBySession.get(sessionId) ?? [], join(directory, file.name)])
      }
    }
  } catch { return [...rows.values()] }
  const requests: CreditRequest[] = []
  let bytes = 0
  for (const scope of fallback) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(scope.sessionId)) continue
    try {
      const files = filesBySession.get(scope.sessionId) ?? []
      if (files.length !== 1) continue
      const stat = await lstat(files[0])
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32 * 1024 * 1024) continue
      bytes += stat.size
      if (bytes > 64 * 1024 * 1024) break
      const parsed = qoderCreditRequests(await readFile(files[0], 'utf8'), scope.turns)
      const nativeRunIds = new Set(parsed.requests.map((request) => request.runId))
      for (const runId of parsed.matched) {
        // Replace an unavailable recorded snapshot instead of adding native
        // evidence to its missing counters. If the transcript has no request
        // evidence yet, retain the recorder's missing-request diagnosis.
        if (nativeRunIds.has(runId)) rows.get(runId)!.evidence = { ...emptyEvidence(), matchedTurns: 1 }
        else rows.get(runId)!.evidence.matchedTurns = 1
      }
      requests.push(...parsed.requests)
    } catch { /* Observation failure must not break the existing USD/token view. */ }
  }
  for (const request of dedupeCreditRequests(requests)) {
    const evidence = rows.get(request.runId)!.evidence
    if (request.credits == null) evidence.missingRequests++
    else {
      evidence.credits = (evidence.credits ?? 0) + request.credits
      evidence.knownRequests++
    }
  }
  for (const row of rows.values()) {
    if (row.evidence.credits != null && !Number.isFinite(row.evidence.credits)) row.evidence.credits = null
  }
  return [...rows.values()]
}

function aggregateCredits(rows: QoderCreditRow[]): QoderCreditEvidence | undefined {
  if (rows.length === 0) return undefined
  const result = { ...emptyEvidence(), totalTurns: 0 }
  const sources = new Set(rows.map((row) => row.evidence.source))
  result.source = sources.size === 1 ? rows[0].evidence.source : 'qoder_mixed_usage'
  for (const { evidence } of rows) {
    if (evidence.credits != null) result.credits = (result.credits ?? 0) + evidence.credits
    result.knownRequests += evidence.knownRequests
    result.missingRequests += evidence.missingRequests
    result.matchedTurns += evidence.matchedTurns
    result.totalTurns += evidence.totalTurns
  }
  if (result.credits != null && !Number.isFinite(result.credits)) result.credits = null
  const reasons = [...new Set(rows.map((row) => row.evidence.omissionReason).filter(Boolean))]
  if (reasons.length) result.omissionReason = reasons.join(' ')
  return result
}

const emptyAggregate = (): UsageAnalyticsAggregate => ({
  inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null,
  costUsd: null, turns: 0, usageRows: 0, inputKnownRows: 0, outputKnownRows: 0, cacheReadKnownRows: 0,
  cacheWriteKnownRows: 0, reasoningKnownRows: 0, tokenKnownRows: 0, costKnownRows: 0,
  exactCostRows: 0, providerReportedCostRows: 0, estimatedCostRows: 0, inferredCostRows: 0
})

type ProviderIdentity = { agent?: UsageAgentId; gateway?: string }

type ProviderIdentityRow = UsageAnalyticsDailyProviderRow & ProviderIdentity

const creditIdentity = (row: QoderCreditRow): { agent: UsageAgentId; gateway?: string } => {
  const agent: UsageAgentId = row.providerId === 'pi' || row.providerId === 'rotom' ? row.providerId : 'qoder'
  return agent === 'qoder' ? { agent } : { agent, gateway: 'qoder' }
}

const identityKey = (identity: ProviderIdentity): string => `${identity.agent ?? 'qoder'}\0${identity.gateway ?? ''}`

const assignCredits = <R extends ProviderIdentity>(rows: QoderCreditRow[], targets: R[]): Map<R, QoderCreditRow[]> => {
  const assigned = new Map<R, QoderCreditRow[]>(targets.map((row) => [row, []]))
  for (const row of rows) {
    const identity = creditIdentity(row)
    const candidates = targets.filter((target) => (target.agent ?? 'qoder') === identity.agent)
    const target = candidates.find((candidate) => (candidate.gateway ?? undefined) === identity.gateway)
      ?? (candidates.length === 1 ? candidates[0] : undefined)
    if (target) assigned.get(target)!.push(row)
  }
  return assigned
}

export function withQoderCredits(analytics: UsageAnalytics, rows: QoderCreditRow[]): UsageAnalytics {
  // A refresh starts from the bare SQLite snapshot. Do not project an already
  // enriched snapshot twice, including mixed canonical-USD/Credits sessions.
  if (analytics.totals.qoderCredits) return analytics
  const dayOf = (ts: number): string => {
    const date = new Date(ts)
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
  }
  const scoped = rows.filter((row) => analytics.days.includes(dayOf(row.tsStart)))
  const evidence = aggregateCredits(scoped)
  const providerTargets = analytics.byProvider.filter((row) => row.provider === 'qoder')
  const providerAssignments = assignCredits(scoped, providerTargets)
  const providerForCredit = new Map<QoderCreditRow, (typeof providerTargets)[number]>()
  for (const [target, assigned] of providerAssignments) {
    for (const row of assigned) providerForCredit.set(row, target)
  }
  // A canonical USD cost takes precedence over the Credit equivalent. Never
  // add another estimate on top of Provider-reported dollars. This projection
  // is read-only; native Credits remain the metering evidence in the ledger.
  const convertible = scoped.filter((row) => row.hasUsdCost != null
    ? row.hasUsdCost === 0
    : providerForCredit.get(row)?.costUsd == null)
  const convertibleRows = new Set(convertible)
  const converted = aggregateCredits(convertible)
  const convert = converted?.credits != null
  const enrich = <T extends UsageAnalyticsAggregate>(row: T, credits: QoderCreditEvidence | undefined, eligible: QoderCreditRow[]): T => {
    const amount = aggregateCredits(eligible)?.credits
    if (amount == null) return { ...row, qoderCredits: credits }
    const knownTurns = eligible.filter((item) => item.evidence.credits != null).length
    return {
      ...row, qoderCredits: credits,
      costUsd: (row.costUsd ?? 0) + amount * QODER_USD_PER_CREDIT,
      costKnownRows: row.costKnownRows + knownTurns,
      estimatedCostRows: row.estimatedCostRows + knownTurns
    }
  }
  const enrichAssigned = <T extends UsageAnalyticsAggregate>(row: T, assigned: QoderCreditRow[]): T =>
    enrich(row, aggregateCredits(assigned), assigned.filter((item) => convertibleRows.has(item)))
  const byProviderBase = analytics.byProvider.map((row) => row.provider === 'qoder'
    ? enrichAssigned(row, providerAssignments.get(row) ?? []) : row)
  const providerGroups = new Map<string, { identity: { agent: UsageAgentId; gateway?: string }; credits: QoderCreditRow[] }>()
  for (const credit of scoped) {
    if (providerForCredit.has(credit)) continue
    const identity = creditIdentity(credit)
    const key = identityKey(identity)
    const group = providerGroups.get(key)
    if (group) group.credits.push(credit)
    else providerGroups.set(key, { identity, credits: [credit] })
  }
  const synthesizedProviders: UsageAnalyticsBreakdownRow[] = []
  for (const { identity, credits } of providerGroups.values()) {
    const evidenceForGroup = aggregateCredits(credits)
    if (evidenceForGroup?.credits == null) continue
    const eligible = credits.filter((item) => convertibleRows.has(item))
    if (aggregateCredits(eligible)?.credits == null) continue
    synthesizedProviders.push(enrich({ provider: 'qoder', model: null, ...identity, ...emptyAggregate() } as UsageAnalyticsBreakdownRow, evidenceForGroup, eligible))
  }
  const byProvider = [...byProviderBase, ...synthesizedProviders]
  const projectedQoder = byProvider.filter((row) => row.provider === 'qoder')
  const existingAgents = new Set(analytics.byAgent.map((row) => row.agent))
  const byAgentBase = analytics.byAgent.map((row) => {
    const assigned = scoped.filter((item) => creditIdentity(item).agent === row.agent)
    return assigned.length ? enrichAssigned(row, assigned) : row
  })
  const agentGroups = new Map<UsageAgentId, QoderCreditRow[]>()
  for (const credit of scoped) {
    const agent = creditIdentity(credit).agent
    if (existingAgents.has(agent)) continue
    agentGroups.set(agent, [...agentGroups.get(agent) ?? [], credit])
  }
  const synthesizedAgents = [...agentGroups]
    .map(([agent, credits]) => ({ agent, credits, evidenceForGroup: aggregateCredits(credits) }))
    .filter(({ evidenceForGroup }) => evidenceForGroup?.credits != null)
    .map(({ agent, credits, evidenceForGroup }) => ({
      agent,
      evidenceForGroup,
      eligible: credits.filter((item) => convertibleRows.has(item))
    }))
    .filter(({ eligible }) => aggregateCredits(eligible)?.credits != null)
    .map(({ agent, evidenceForGroup, eligible }) =>
      enrich({ agent, ...emptyAggregate() }, evidenceForGroup, eligible))
  const byAgent = [...byAgentBase, ...synthesizedAgents]
  const byDay = analytics.byDay.map((row) => enrichAssigned(row, scoped.filter((item) => dayOf(item.tsStart) === row.day)))

  const dailyProviderRows = (day: string): ProviderIdentityRow[] => {
    const dayCredits = scoped.filter((item) => dayOf(item.tsStart) === day)
    const existing = analytics.dailyByProvider.filter((row) => row.provider === 'qoder' && row.day === day) as ProviderIdentityRow[]
    const assignments = assignCredits(dayCredits, existing)
    const assignedDay = new Set<QoderCreditRow>()
    for (const assigned of assignments.values()) for (const credit of assigned) assignedDay.add(credit)
    const rows = existing.map((row) => enrichAssigned(row, assignments.get(row) ?? []))
    const groups = new Map<string, { identity: { agent: UsageAgentId; gateway?: string }; credits: QoderCreditRow[] }>()
    for (const credit of dayCredits) {
      if (assignedDay.has(credit)) continue
      const identity = creditIdentity(credit)
      const key = identityKey(identity)
      const group = groups.get(key)
      if (group) group.credits.push(credit)
      else groups.set(key, { identity, credits: [credit] })
    }
    // Q12：没有账本记录时，仅在当天有已知 Credits 且有可折算的金额时补点。
    for (const { identity, credits } of groups.values()) {
      const evidenceForGroup = aggregateCredits(credits)
      if (evidenceForGroup?.credits == null) continue
      const eligible = credits.filter((item) => convertibleRows.has(item))
      if (aggregateCredits(eligible)?.credits == null) continue
      rows.push(enrich({ day, provider: 'qoder', ...identity, ...emptyAggregate() } as ProviderIdentityRow, evidenceForGroup, eligible))
    }
    return rows
  }
  const dailyByProvider = [...analytics.dailyByProvider.filter((row) => row.provider !== 'qoder'),
    ...analytics.days.flatMap((day) => dailyProviderRows(day))]
    .sort((a, b) => a.day.localeCompare(b.day) || a.provider.localeCompare(b.provider)
      || ((a as ProviderIdentityRow).agent ?? '').localeCompare((b as ProviderIdentityRow).agent ?? '')
      || ((a as ProviderIdentityRow).gateway ?? '').localeCompare((b as ProviderIdentityRow).gateway ?? ''))

  const dailyAgentRows = (day: string): UsageAnalyticsDailyAgentRow[] => {
    const dayCredits = scoped.filter((item) => dayOf(item.tsStart) === day)
    const existing = analytics.dailyByAgent.filter((row) => row.day === day)
    const rows = existing.map((row) => enrichAssigned(row, dayCredits.filter((item) => creditIdentity(item).agent === row.agent)))
    const groups = new Map<UsageAgentId, QoderCreditRow[]>()
    for (const credit of dayCredits) {
      const agent = creditIdentity(credit).agent
      groups.set(agent, [...groups.get(agent) ?? [], credit])
    }
    for (const [agent, credits] of groups) {
      if (existing.some((row) => row.agent === agent)) continue
      const evidenceForGroup = aggregateCredits(credits)
      if (evidenceForGroup?.credits == null) continue
      const eligible = credits.filter((item) => convertibleRows.has(item))
      if (aggregateCredits(eligible)?.credits == null) continue
      rows.push(enrich({ day, agent, ...emptyAggregate() }, evidenceForGroup, eligible))
    }
    return rows
  }
  const dailyByAgent = [...analytics.dailyByAgent.filter((row) => !analytics.days.includes(row.day)),
    ...analytics.days.flatMap((day) => dailyAgentRows(day))]
    .sort((a, b) => a.day.localeCompare(b.day) || a.agent.localeCompare(b.agent))
  return {
    ...analytics,
    totals: enrich(analytics.totals, evidence, convertible),
    byProvider,
    byAgent,
    // Credits are attributed to a Provider/turn, not to an auto-routed model.
    byModel: convert && evidence?.credits != null && projectedQoder.length > 0
      ? [...analytics.byModel.filter((row) => row.provider !== 'qoder'), ...projectedQoder]
      : analytics.byModel,
    byDay,
    dailyByProvider,
    dailyByAgent
  }
}
