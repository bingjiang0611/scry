import { readJson } from './io.js'
import { listRecordSummaries } from './store-summary.js'
import { recorderQuarantineIndexPath, recorderSessionRoot, recorderTurnRoot } from './runtime-state.js'
import { pathExists } from './daemon-owner.js'
import type { ProviderId } from '../../shared/provider.js'

export type GenerationGapEvidence = 'quarantined' | 'turn_state_present' | 'no_local_trace'

export interface GenerationGap {
  generation: number
  evidence: GenerationGapEvidence
}

export interface SessionGenerationGaps {
  provider: ProviderId
  sessionId: string
  committed: number
  maxGeneration: number
  gaps: GenerationGap[]
  more: number
}

const MAX_SESSIONS = 20
const MAX_GAPS_PER_SESSION = 10

export async function generationContinuity(
  dataRoot: string
): Promise<{ sessions: number; generations: number; reported: SessionGenerationGaps[] }> {
  const committed = new Map<string, { provider: ProviderId; sessionId: string; generations: Set<number> }>()
  for (const summary of await listRecordSummaries(dataRoot)) {
    const key = `${summary.provider}\u0000${summary.sessionId}`
    const entry = committed.get(key) ?? { provider: summary.provider, sessionId: summary.sessionId, generations: new Set<number>() }
    entry.generations.add(summary.generation)
    committed.set(key, entry)
  }
  const reported: SessionGenerationGaps[] = []
  let sessions = 0
  let generations = 0
  for (const entry of committed.values()) {
    const maxGeneration = Math.max(...entry.generations)
    if (entry.generations.size === maxGeneration) continue
    const gaps: GenerationGap[] = []
    let missing = 0
    for (let generation = 1; generation <= maxGeneration; generation++) {
      if (entry.generations.has(generation)) continue
      generations++
      missing++
      if (gaps.length >= MAX_GAPS_PER_SESSION) continue
      gaps.push({ generation, evidence: await gapEvidence(dataRoot, entry.provider, entry.sessionId, generation) })
    }
    sessions++
    if (reported.length < MAX_SESSIONS) {
      reported.push({
        provider: entry.provider,
        sessionId: entry.sessionId,
        committed: entry.generations.size,
        maxGeneration,
        gaps,
        more: missing - gaps.length
      })
    }
  }
  return { sessions, generations, reported }
}

async function gapEvidence(
  dataRoot: string,
  provider: ProviderId,
  sessionId: string,
  generation: number
): Promise<GenerationGapEvidence> {
  const sessionDir = recorderSessionRoot(dataRoot, provider, sessionId)
  const indexed = await readJson<string[]>(recorderQuarantineIndexPath(sessionDir))
  if (Array.isArray(indexed) && indexed.includes(String(generation).padStart(8, '0'))) return 'quarantined'
  return await pathExists(recorderTurnRoot(sessionDir, generation)) ? 'turn_state_present' : 'no_local_trace'
}

export function describeGenerationGaps(gaps: SessionGenerationGaps): string {
  const listed = gaps.gaps.map((gap) => `${gap.generation} (${gap.evidence})`).join(', ')
  return `${gaps.provider}/${gaps.sessionId}: ${gaps.committed} committed up to generation ${gaps.maxGeneration}, missing ${listed}` +
    (gaps.more > 0 ? `, +${gaps.more} more` : '')
}