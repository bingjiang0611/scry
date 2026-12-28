import { describe, expect, it } from 'vitest'
import type { QoderCreditScope } from './qoder-credits'
import { withQoderCredits } from './qoder-credits'
import { buildUsageAnalytics } from './span-ledger'

// Q12：本例验证没有账本记录、但有可折算为美元的 Qoder Credits 的日期也会补点。
const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
const today = new Date(2026, 8, 9, 12).getTime()
const twoDaysAgo = new Date(2026, 8, 7, 12).getTime()
const scope = (tsStart: number, runId: string): QoderCreditScope => ({ sessionId, cwd: '/repo', runId, tsStart })
const creditRow = (tsStart: number, runId: string, credits: number) => ({
  ...scope(tsStart, runId),
  evidence: {
    credits, knownRequests: 1, missingRequests: 0, matchedTurns: 1, totalTurns: 1,
    source: 'qoder_native_transcript' as const, completeness: 'partial' as const
  }
})

describe('Qoder Credits 的每日补齐', () => {
  it('只有 Credits 没有账本记录的日子也补一个点', () => {
    const analytics = buildUsageAnalytics({
      nowMs: today, rangeDays: 7,
      tokens: [{
        tsStart: today, provider: 'qoder', model: 'model-a', inputTokens: 100, outputTokens: 20,
        cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, runId: 'run-today'
      }],
      costs: []
    })
    const enriched = withQoderCredits(analytics, [creditRow(today, 'run-today', 1), creditRow(twoDaysAgo, 'run-old', 2.5)])
    const daily = enriched.dailyByProvider.filter((row) => row.provider === 'qoder')
    expect(daily.map((row) => row.day)).toEqual(['2026-09-07', '2026-09-09'])
    expect(daily[0]).toMatchObject({ costUsd: 0.025, estimatedCostRows: 1, qoderCredits: { credits: 2.5 } })
    expect(daily[1]).toMatchObject({ costUsd: 0.01, turns: 1 })
    expect(enriched.dailyByProvider.filter((row) => row.provider === 'qoder')).toHaveLength(2)
    expect(enriched.dailyByAgent.find((row) => row.agent === 'qoder' && row.day === '2026-09-07')).toMatchObject({ costUsd: 0.025 })
  })

  it('按 Agent 的行也带上 Credit 折算的金额', () => {
    const analytics = buildUsageAnalytics({
      nowMs: today, rangeDays: 7,
      tokens: [{
        tsStart: today, provider: 'qoder', model: 'model-a', inputTokens: 100, outputTokens: 20,
        cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, runId: 'run-today'
      }],
      costs: []
    })
    const enriched = withQoderCredits(analytics, [creditRow(today, 'run-today', 2.5)])
    expect(enriched.byAgent.find((row) => row.agent === 'qoder')).toMatchObject({ costUsd: 0.025, costKnownRows: 1 })
    expect(enriched.byModel.find((row) => row.agent === 'qoder')).toMatchObject({ costUsd: 0.025 })
  })

  it('同一 Provider 的原生与 Pi/Rotom 身份各自保留用量和 Credits 且总额守恒', () => {
    const analytics = buildUsageAnalytics({
      nowMs: today, rangeDays: 7,
      tokens: [
        {
          tsStart: today, provider: 'qoder', model: 'qoder-native', inputTokens: 100, outputTokens: 20,
          cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, runId: 'run-native',
          providerId: 'qoder', runtimeProvider: 'qoder_cli'
        },
        {
          tsStart: today, provider: 'qoder', model: 'qoder-pi', inputTokens: 200, outputTokens: 40,
          cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, runId: 'run-pi',
          providerId: 'pi', runtimeProvider: 'pi_rpc', upstreamProvider: 'qoder'
        },
        {
          tsStart: today, provider: 'qoder', model: 'qoder-rotom', inputTokens: 300, outputTokens: 60,
          cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, runId: 'run-rotom',
          providerId: 'rotom', runtimeProvider: 'pi_rpc', upstreamProvider: 'qoder'
        }
      ],
      costs: []
    })
    const native = { ...scope(today, 'run-native'), providerId: 'qoder' as const,
      evidence: { credits: 1, knownRequests: 1, missingRequests: 0, matchedTurns: 1, totalTurns: 1,
        source: 'qoder_native_transcript' as const, completeness: 'partial' as const } }
    const pi = { ...scope(today, 'run-pi'), providerId: 'pi' as const,
      evidence: { credits: 2, knownRequests: 1, missingRequests: 0, matchedTurns: 1, totalTurns: 1,
        source: 'pi_qoder_credit_observation' as const, completeness: 'partial' as const } }
    const rotom = { ...scope(today, 'run-rotom'), providerId: 'rotom' as const,
      evidence: { credits: 3, knownRequests: 1, missingRequests: 0, matchedTurns: 1, totalTurns: 1,
        source: 'pi_qoder_credit_observation' as const, completeness: 'partial' as const } }
    const enriched = withQoderCredits(analytics, [native, pi, rotom])
    const providers = enriched.byProvider.filter((row) => row.provider === 'qoder')
    expect(providers).toHaveLength(3)
    expect(providers.find((row) => row.agent === 'qoder')).toMatchObject({
      inputTokens: 100, costUsd: 0.01, qoderCredits: { credits: 1 }
    })
    expect(providers.find((row) => row.agent === 'pi' && row.gateway === 'qoder')).toMatchObject({
      inputTokens: 200, costUsd: 0.02, qoderCredits: { credits: 2 }
    })
    expect(providers.find((row) => row.agent === 'rotom' && row.gateway === 'qoder')).toMatchObject({
      inputTokens: 300, costUsd: 0.03, qoderCredits: { credits: 3 }
    })
    expect(enriched.totals).toMatchObject({ inputTokens: 600, costUsd: 0.06, qoderCredits: { credits: 6 } })
    expect(providers.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)).toBeCloseTo(0.06)
    const daily = enriched.dailyByProvider.filter((row) => row.provider === 'qoder' && row.day === '2026-09-09')
    expect(daily).toHaveLength(3)
    expect(daily.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)).toBeCloseTo(0.06)
    expect(daily.reduce((sum, row) => sum + (row.inputTokens ?? 0), 0)).toBe(600)
    expect(enriched.dailyByAgent.find((row) => row.agent === 'qoder' && row.day === '2026-09-09'))
      .toMatchObject({ costUsd: 0.01, qoderCredits: { credits: 1 } })
    expect(enriched.dailyByAgent.find((row) => row.agent === 'pi' && row.day === '2026-09-09'))
      .toMatchObject({ costUsd: 0.02, qoderCredits: { credits: 2 } })
    expect(enriched.dailyByAgent.find((row) => row.agent === 'rotom' && row.day === '2026-09-09'))
      .toMatchObject({ costUsd: 0.03, qoderCredits: { credits: 3 } })
    expect(enriched.byAgent.find((row) => row.agent === 'qoder')).toMatchObject({ costUsd: 0.01 })
    expect(enriched.byAgent.find((row) => row.agent === 'pi')).toMatchObject({ costUsd: 0.02 })
    expect(enriched.byAgent.find((row) => row.agent === 'rotom')).toMatchObject({ costUsd: 0.03 })
    const models = enriched.byModel.filter((row) => row.provider === 'qoder')
    expect(models).toHaveLength(3)
    expect(models.every((row) => row.model === null)).toBe(true)
    expect(models.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)).toBeCloseTo(0.06)
  })

  it('一个身份有 canonical USD 时不把另一个身份的 Credits 折算也吞掉', () => {
    const analytics = buildUsageAnalytics({
      nowMs: today, rangeDays: 7,
      tokens: [
        {
          tsStart: today, provider: 'qoder', model: 'qoder-native', inputTokens: 100, outputTokens: 20,
          cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, runId: 'run-native',
          providerId: 'qoder', runtimeProvider: 'qoder_cli'
        },
        {
          tsStart: today, provider: 'qoder', model: 'qoder-pi', inputTokens: 200, outputTokens: 40,
          cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, runId: 'run-pi',
          providerId: 'pi', runtimeProvider: 'pi_rpc', upstreamProvider: 'qoder'
        }
      ],
      costs: [{
        tsStart: today, provider: 'qoder', model: 'qoder-pi', costUsd: 3,
        costSource: 'provider_reported', confidence: 'provider_reported',
        providerId: 'pi', runtimeProvider: 'pi_rpc', upstreamProvider: 'qoder'
      } as never]
    })
    const rows = [
      { ...scope(today, 'run-native'), providerId: 'qoder' as const, evidence: { credits: 2, knownRequests: 1,
        missingRequests: 0, matchedTurns: 1, totalTurns: 1, source: 'qoder_native_transcript' as const, completeness: 'partial' as const } },
      { ...scope(today, 'run-pi'), providerId: 'pi' as const, evidence: { credits: 200, knownRequests: 1,
        missingRequests: 0, matchedTurns: 1, totalTurns: 1, source: 'pi_qoder_credit_observation' as const, completeness: 'partial' as const } }
    ]
    const enriched = withQoderCredits(analytics, rows)
    const providers = enriched.byProvider.filter((row) => row.provider === 'qoder')
    expect(providers.find((row) => row.agent === 'pi')).toMatchObject({ costUsd: 3, qoderCredits: { credits: 200 } })
    expect(providers.find((row) => row.agent === 'qoder')).toMatchObject({ costUsd: 0.02, qoderCredits: { credits: 2 } })
    expect(enriched.totals).toMatchObject({ costUsd: 3.02, estimatedCostRows: 1, providerReportedCostRows: 1 })
  })

  it('旧账本行缺少 gateway 时同一天不重复合成 Credit 行', () => {
    const analytics = buildUsageAnalytics({
      nowMs: today, rangeDays: 7,
      tokens: [{
        tsStart: today, provider: 'qoder', model: 'qoder-pi', inputTokens: 200, outputTokens: 40,
        cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, runId: 'run-pi',
        providerId: 'pi', runtimeProvider: 'pi_rpc'
      }],
      costs: []
    })
    const legacy = analytics.dailyByProvider.find((row) => row.provider === 'qoder' && row.day === '2026-09-09')
    expect(legacy).toMatchObject({ agent: 'pi' })
    expect((legacy as { gateway?: string }).gateway).toBeUndefined()
    const enriched = withQoderCredits(analytics, [{
      ...scope(today, 'run-pi'), providerId: 'pi',
      evidence: { credits: 2.5, knownRequests: 1, missingRequests: 0, matchedTurns: 1, totalTurns: 1,
        source: 'pi_qoder_credit_observation', completeness: 'partial' }
    }])
    const daily = enriched.dailyByProvider.filter((row) => row.provider === 'qoder' && row.day === '2026-09-09')
    expect(daily).toHaveLength(1)
    expect(daily[0]).toMatchObject({ agent: 'pi', costUsd: 0.025, qoderCredits: { credits: 2.5 } })
    expect(enriched.totals).toMatchObject({ costUsd: 0.025, qoderCredits: { credits: 2.5 } })
    expect(enriched.byProvider.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)).toBeCloseTo(enriched.totals.costUsd ?? 0)
    expect(enriched.dailyByProvider.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)).toBeCloseTo(enriched.totals.costUsd ?? 0)
  })

  it('没有账本记录的 Credit 身份在 byProvider/byAgent/byModel 汇总中保留且与 totals 守恒', () => {
    const analytics = buildUsageAnalytics({
      nowMs: today, rangeDays: 7,
      tokens: [{
        tsStart: today, provider: 'qoder', model: 'qoder-native', inputTokens: 100, outputTokens: 20,
        cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, runId: 'run-native',
        providerId: 'qoder', runtimeProvider: 'qoder_cli'
      }],
      costs: []
    })
    const enriched = withQoderCredits(analytics, [
      { ...scope(today, 'run-native'), providerId: 'qoder', evidence: { credits: 1, knownRequests: 1,
        missingRequests: 0, matchedTurns: 1, totalTurns: 1, source: 'qoder_native_transcript', completeness: 'partial' } },
      { ...scope(twoDaysAgo, 'run-pi'), providerId: 'pi', evidence: { credits: 2.5, knownRequests: 1,
        missingRequests: 0, matchedTurns: 1, totalTurns: 1, source: 'pi_qoder_credit_observation', completeness: 'partial' } }
    ])
    expect(enriched.totals).toMatchObject({ costUsd: 0.035, qoderCredits: { credits: 3.5 } })
    expect(enriched.byProvider.find((row) => row.agent === 'pi' && row.gateway === 'qoder'))
      .toMatchObject({ provider: 'qoder', costUsd: 0.025, qoderCredits: { credits: 2.5 } })
    expect(enriched.byAgent.find((row) => row.agent === 'pi'))
      .toMatchObject({ costUsd: 0.025, qoderCredits: { credits: 2.5 } })
    expect(enriched.byModel.find((row) => row.agent === 'pi' && row.gateway === 'qoder'))
      .toMatchObject({ provider: 'qoder', costUsd: 0.025, qoderCredits: { credits: 2.5 } })
    expect(enriched.byProvider.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)).toBeCloseTo(0.035)
    expect(enriched.byAgent.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)).toBeCloseTo(0.035)
    expect(enriched.byModel.reduce((sum, row) => sum + (row.costUsd ?? 0), 0)).toBeCloseTo(0.035)
  })

  it('没有账本记录的日期按 Credits 的真实身份补点，不归到错误的 Agent', () => {
    const analytics = buildUsageAnalytics({
      nowMs: today, rangeDays: 7,
      tokens: [{
        tsStart: today, provider: 'qoder', model: 'qoder-native', inputTokens: 100, outputTokens: 20,
        cacheReadTokens: null, cacheWriteTokens: null, reasoningTokens: null, runId: 'run-native',
        providerId: 'qoder', runtimeProvider: 'qoder_cli'
      }],
      costs: []
    })
    const enriched = withQoderCredits(analytics, [
      { ...scope(today, 'run-native'), providerId: 'qoder' as const, evidence: { credits: 1, knownRequests: 1,
        missingRequests: 0, matchedTurns: 1, totalTurns: 1, source: 'qoder_native_transcript' as const, completeness: 'partial' as const } },
      { ...scope(twoDaysAgo, 'run-pi'), providerId: 'pi' as const, evidence: { credits: 2.5, knownRequests: 1,
        missingRequests: 0, matchedTurns: 1, totalTurns: 1, source: 'pi_qoder_credit_observation' as const, completeness: 'partial' as const } }
    ])
    const oldDay = enriched.dailyByProvider.filter((row) => row.provider === 'qoder' && row.day === '2026-09-07')
    expect(oldDay).toHaveLength(1)
    expect(oldDay[0]).toMatchObject({ agent: 'pi', gateway: 'qoder', costUsd: 0.025, qoderCredits: { credits: 2.5 } })
    expect(enriched.dailyByAgent.filter((row) => row.day === '2026-09-07')).toMatchObject([
      { agent: 'pi', costUsd: 0.025, qoderCredits: { credits: 2.5 } }
    ])
  })
})
