import {
  normalizeTurnRepositoryLocation,
  TURN_REPOSITORY_LOCATION_LIMITS,
  type TurnRepositoryLocation
} from '../turn-repository-location.js'
import type { TurnDiffSnapshot } from '../turn-diff.js'

type TurnDiffRecord = Omit<TurnDiffSnapshot, 'version' | 'repositoryLocation'> & {
  repositoryLocation?: TurnRepositoryLocation
}

/**
 * Grants each captured turn diff at most one repository location, highest-evidence first.
 *
 * A repository this turn changed outranks one it merely touched: with 45 repositories and a 32
 * location budget, filling slots in appearance order would drop exactly the locations that matter.
 * Entries below the budget, and unchanged entries that carry neither a value nor a fact ("not read"
 * is not evidence), keep no location at all — that is bytes and a slot returned, not a hidden state.
 */
export function withTurnDiffRepositoryLocations(diffSnapshots: TurnDiffSnapshot[]): TurnDiffRecord[] {
  const hasValue = (location: TurnRepositoryLocation): boolean =>
    !!(location.remote || location.commitBefore || location.commitAfter) ||
    location.branch !== undefined || location.branchAfter !== undefined
  const isFact = (location: TurnRepositoryLocation): boolean =>
    location.remoteStatus === 'absent' || location.remoteStatus === 'unsupported' || location.branchStatus === 'detached'
  const isNotSampled = (location: TurnRepositoryLocation): boolean =>
    location.remoteStatus === 'not_sampled' &&
    location.branchStatus === 'not_sampled' &&
    location.commitStatus === 'not_sampled' &&
    !hasValue(location)
  const notSampledIndices = new Map<number, TurnRepositoryLocation>()
  const candidates = diffSnapshots.flatMap((diff, index) => {
    const { version: _version, repositoryLocation: rawLocation, ...record } = diff
    const repositoryLocation = normalizeTurnRepositoryLocation(rawLocation)
    if (repositoryLocation && isNotSampled(repositoryLocation)) {
      notSampledIndices.set(index, repositoryLocation)
      return []
    }
    const wanted = !!record.repoRoot && !!repositoryLocation &&
      (record.files.length > 0 || hasValue(repositoryLocation) || isFact(repositoryLocation))
    return wanted ? [{ index, record, repositoryLocation: repositoryLocation! }] : []
  })
  candidates.sort((left, right) => Number(right.record.files.length > 0) - Number(left.record.files.length > 0) || left.index - right.index)
  const locatedRepositories = new Set<string>()
  const granted = new Map<number, TurnRepositoryLocation>()
  for (const { index, record, repositoryLocation } of candidates) {
    if (locatedRepositories.has(record.repoRoot!)) continue
    if (locatedRepositories.size >= TURN_REPOSITORY_LOCATION_LIMITS.repositories) break
    locatedRepositories.add(record.repoRoot!)
    granted.set(index, repositoryLocation)
  }
  return diffSnapshots.map((diff, index) => {
    const { version: _version, repositoryLocation: _raw, ...record } = diff
    const repositoryLocation = granted.get(index) ?? notSampledIndices.get(index)
    return repositoryLocation ? { ...record, repositoryLocation } : record
  })
}
